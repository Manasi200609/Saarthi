/**
 * Deterministic mock places provider (P4). Clearly labelled isMock: true so no
 * one mistakes it for real nearby-place data. It emits origin-relative
 * SYNTHETIC candidates - the same small offsets for every origin, so tests
 * stay deterministic - and never pretends to know a real city or venue.
 *
 * Sentinel query prefixes give tests deterministic hooks without touching
 * production behavior:
 *   "FAIL:"    -> provider throws (simulated outage)
 *   "EMPTY:"   -> provider returns an empty array (genuine zero results)
 *   "MALFORMED:" -> provider returns records that fail normalization
 *   "DUP:"     -> provider returns duplicate ids plus one valid record
 *
 * A real vendor adapter (added in a later phase behind config, the same way
 * providers/index.js selects media/reasoner providers) would map its vendor
 * payload into the raw-record shape documented in services/placeSearch.js.
 */
export class MockPlacesProvider {
  constructor() {
    this.name = "mock-places";
    this.isMock = true;
    /** Monotonic synthetic id counter; never reused within a process. */
    this._nextId = 1;
  }

  async searchPlaces({ query, origin, limit }) {
    if (typeof query === "string" && query.startsWith("FAIL:")) {
      throw new Error("mock places provider: simulated provider failure");
    }
    if (typeof query === "string" && query.startsWith("EMPTY:")) {
      return [];
    }
    if (typeof query === "string" && query.startsWith("MALFORMED:")) {
      return [
        {
          place_id: "",
          display_name: "Missing id",
          geometry: { location: { lat: origin.lat, lng: origin.lng } },
        },
        {
          place_id: "malformed-2",
          display_name: "Missing coordinates",
          geometry: { location: {} },
        },
      ];
    }
    if (typeof query === "string" && query.startsWith("DUP:")) {
      const a = this._record("dup-a", "First Duplicate Pharmacy", origin, 0.001, 0.001);
      const aPrime = this._record("dup-a", "Second Duplicate Pharmacy", origin, 0.002, 0.002);
      const b = this._record("dup-b", "Corner Clinic", origin, 0.003, 0.000);
      return [a, aPrime, b];
    }

    const wanted = String(query || "").toLowerCase();
    const category = wanted.split(/\s+/)[0] || "place";
    const count = Math.max(1, Math.min(limit || DEFAULT_MOCK_COUNT, DEFAULT_MOCK_COUNT));
    const records = [];
    for (let i = 0; i < count; i++) {
      // Deterministic small offsets relative to the CALLER-SUPPLIED origin.
      // No absolute coordinates exist in this file: the provider has no idea
      // where the user is beyond what was passed in, by design.
      const dLat = 0.0005 * (i + 1);
      const dLng = 0.0005 * ((i % 3) + 1);
      records.push(
        this._record(
          "mock-place-" + this._nextId,
          "Synthetic " + category + " #" + (i + 1),
          origin,
          dLat,
          dLng,
        ),
      );
      this._nextId += 1;
    }
    return records;
  }

  _record(id, name, origin, dLat, dLng) {
    return {
      place_id: id,
      display_name: name,
      geometry: {
        location: {
          lat: origin.lat + dLat,
          lng: origin.lng + dLng,
        },
      },
      formatted_address: "Synthetic address near (" + origin.lat + ", " + origin.lng + ")",
      category: String(name).split(" ")[1] || "place",
    };
  }
}

const DEFAULT_MOCK_COUNT = 3;
