class LocationService {
  /**
   * Default location freshness window for walking navigation.
   * A reading older than this (from its real device timestamp, not from
   * Date.now() when the callback fired) is treated as stale.
   *
   * Chosen so a walking user gets a timely-but-not-spammy notion of
   * current position. It is intentionally separable from route freshness
   * (P1 already established routeFreshness != location freshness).
   */
  static DEFAULT_FRESH_MS = 25000;

  /** @param {object} [options] */
  constructor(options = {}) {
    if (typeof options?.freshMs === "number" && Number.isFinite(options.freshMs) && options.freshMs > 0) {
      this._freshMs = options.freshMs;
    } else {
      this._freshMs = LocationService.DEFAULT_FRESH_MS;
    }

    this._permission = "IDLE";
    this._position = null;
    this._watchId = null;
    this._defaults = {
      enableHighAccuracy: options.enableHighAccuracy ?? true,
      timeoutMs: options.timeoutMs ?? 10000,
      maximumAgeMs: options.maximumAgeMs ?? 5000,
    };
  }

  // ------------------------------------------------------------------
  // Public read-only state
  // ------------------------------------------------------------------

  get permission() {
    return this._permission;
  }

  /** Defensive copy of the current validated position, or null. */
  get position() {
    return this._position ? { ...this._position } : null;
  }

  get freshMs() {
    return this._freshMs;
  }

  // ------------------------------------------------------------------
  // Freshness
  // ------------------------------------------------------------------

  /**
   * Freshness is computed from the POSITION's real device timestamp, not from
   * the time the callback fired. A stale reading stays stale even if the
   * browser just delivered it.
   */
  isFresh(positionOrNow, now) {
    const position =
      typeof positionOrNow === "number"
        ? this._position
        : positionOrNow ?? this._position;
    const referenceNow =
      typeof positionOrNow === "number" ? positionOrNow : now ?? Date.now();

    if (!position) return false;
    if (typeof referenceNow !== "number" || !Number.isFinite(referenceNow)) {
      return false;
    }
    return referenceNow - position.timestamp <= this._freshMs;
  }

  isStale(positionOrNow, now) {
    if (typeof positionOrNow === "number") {
      return this._position !== null && !this.isFresh(positionOrNow, now);
    }
    return this._position !== null && !this.isFresh(positionOrNow, now);
  }

  // ------------------------------------------------------------------
  // Configuration
  // ------------------------------------------------------------------

  setFreshMs(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      throw new Error("freshMs must be a positive finite number");
    }
    this._freshMs = ms;
  }

  // ------------------------------------------------------------------
  // Permission request (blocking call that also sets initial position)
  // ------------------------------------------------------------------

  requestPermission() {
    if (this._permission === "DENIED") return Promise.resolve("DENIED");
    if (!("geolocation" in navigator)) {
      this._permission = "UNAVAILABLE";
      return Promise.resolve("UNAVAILABLE");
    }

    this._permission = "REQUESTING";

    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => this._handleSuccess(pos, () => resolve("ACTIVE")),
        (err) => this._handleError(err, () => resolve(this._permission)),
        this._options()
      );
    });
  }

  // ------------------------------------------------------------------
  // One-shot current position (no state mutation)
  // ------------------------------------------------------------------

  async getCurrentPosition() {
    if (!("geolocation" in navigator)) return null;
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve(this._normalizePosition(pos)),
        () => resolve(null),
        this._options()
      );
    });
  }

  // ------------------------------------------------------------------
  // Watch position
  // ------------------------------------------------------------------

  /**
   * Start watching. Idempotent: calling startWatch when already watching
   * returns the existing watch id without creating a second browser watcher.
   */
  startWatch() {
    if (!("geolocation" in navigator)) return null;
    if (this._watchId !== null) return this._watchId;

    this._watchId = navigator.geolocation.watchPosition(
      (pos) => this._handleSuccess(pos, () => {}),
      (err) => this._handleError(err, () => {}),
      this._options()
    );
    return this._watchId;
  }

  /**
   * Cleanly stop the current watch. Safe to call when not watching.
   */
  stopWatch() {
    if (this._watchId !== null && "geolocation" in navigator) {
      navigator.geolocation.clearWatch(this._watchId);
    }
    this._watchId = null;
  }

  // ------------------------------------------------------------------
  // Error normalization
  // ------------------------------------------------------------------

  errorForKind(kind) {
    switch (kind) {
      case "PERMISSION_DENIED":
        return { kind: "PERMISSION_DENIED", message: "Location permission is required for navigation." };
      case "POSITION_UNAVAILABLE":
        return { kind: "POSITION_UNAVAILABLE", message: "Device location is unavailable." };
      case "TIMEOUT":
        return { kind: "TIMEOUT", message: "Location request timed out." };
      case "STALE":
        return { kind: "STALE", message: "Last known location is stale." };
      default:
        return { kind: "LOCATION_ERROR", message: "Location error." };
    }
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  _options() {
    return {
      enableHighAccuracy: this._defaults.enableHighAccuracy,
      timeout: this._defaults.timeoutMs,
      maximumAge: this._defaults.maximumAgeMs,
    };
  }

  _handleSuccess(pos, done) {
    const position = this._normalizePosition(pos);
    if (!position) {
      // Browser returned malformed data: keep permission as-is only if already
      // ACTIVE; otherwise move to ERROR. Never fabricate coordinates.
      if (this._permission !== "ACTIVE") this._permission = "ERROR";
      this._position = null;
      done();
      return;
    }
    this._permission = "ACTIVE";
    this._position = position;
    done();
  }

  _handleError(err, done) {
    const code = err && typeof err.code === "number" ? err.code : null;
    if (code === 1) {
      // PERMISSION_DENIED — stay honest; do not invent coordinates.
      this._permission = "DENIED";
      this._position = null;
    } else if (code === 2) {
      this._permission = "UNAVAILABLE";
      this._position = null;
    } else if (code === 3) {
      // Timeout: the device didn't get a fix. We remain in the prior state
      // only if we already have a good reading; otherwise move to ERROR.
      if (this._permission !== "ACTIVE") this._permission = "ERROR";
      this._position = null;
    } else {
      this._permission = "ERROR";
      this._position = null;
    }
    done();
  }

  /**
   * Normalize a browser GeolocationPosition into Sarthi's location contract:
   *   { lat: number, lng: number, accuracyM: number, timestamp: number }
   *
   * Rules:
   *  - lat must be finite and within [-90, 90]
   *  - lng must be finite and within [-180, 180]
   *  - accuracyM must be finite and >= 0
   *  - timestamp must be the device's real location timestamp (not Date.now())
   *
   * Malformed browser data is rejected explicitly — never silently repaired.
   */
  _normalizePosition(raw) {
    if (!raw || typeof raw !== "object") return null;

    const rawLat = raw.coords?.latitude;
    const rawLng = raw.coords?.longitude;
    const rawAccuracy = raw.coords?.accuracy;
    const rawTs = raw.timestamp;

    const toFiniteNumber = (value) => {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      return value;
    };

    const lat = toFiniteNumber(rawLat);
    const lng = toFiniteNumber(rawLng);
    const accuracyM = toFiniteNumber(rawAccuracy);

    if (lat === null || lng === null || accuracyM === null) return null;

    if (lat < -90 || lat > 90) return null;
    if (lng < -180 || lng > 180) return null;
    if (accuracyM < 0) return null;

    // timestamp must be a non-negative integer from the device.
    const ts = rawTs;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) return null;
    if (!Number.isInteger(ts)) return null;

    return { lat, lng, accuracyM, timestamp: ts };
  }
}

export { LocationService };
