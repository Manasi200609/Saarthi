/** P2 — Device location tests (hermetic, Node-compatible).

Hermetic: all navigator.geolocation interactions are mocked at the test
boundary. No real GPS, no browser, no network. No mock coordinates injected
into production code paths by default.

Test normalization, validation, state model, freshness, watch guards, and
error normalization — not the browser API itself.

Usage: node frontend/src/services/location.test.js
*/

import { LocationService } from "./location.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

// ---------------------------------------------------------------------------
// Minimal mock navigator.geolocation used by the browser-facing tests.
// ---------------------------------------------------------------------------

let mockGeolocation = null;

function installMockGeolocation(descriptor) {
  mockGeolocation = {
    clearWatchCalls: 0,
    lastWatchOptions: null,
    descriptor: descriptor ?? { positions: [], errors: [] },
  };

  Object.defineProperty(globalThis, "navigator", {
    value: {
      geolocation: {
        getCurrentPosition: (success, error, options) => {
          const items = mockGeolocation.descriptor.positions || [];
          const errs = mockGeolocation.descriptor.errors || [];
          if (errs.length > 0 && items.length === 0) {
            error(errs[0]);
            return;
          }
          for (const pos of items) {
            if (pos && pos.coords) success(pos);
            else error(errs[0] || { code: 2 });
            return;
          }
          if (errs.length > 0) error(errs[0]);
        },
        watchPosition: (success, error, options) => {
          mockGeolocation.lastWatchOptions = options ?? null;
          mockGeolocation.clearWatchCalls = 0;
          const w = {
            id: Math.random().toString(36).slice(2),
            stop: () => {
              mockGeolocation.clearWatchCalls++;
            },
          };
          if (mockGeolocation.descriptor.watchFire) {
            mockGeolocation.descriptor.watchFire(w);
          }
          return w;
        },
        clearWatch: (id) => {
          mockGeolocation.clearWatchCalls++;
        },
      },
    },
    configurable: true,
    writable: true,
  });
}

function uninstallMockGeolocation() {
  delete globalThis.navigator;
  mockGeolocation = null;
}

function makePos(lat, lng, accuracyM, timestamp) {
  return {
    coords: {
      latitude: lat,
      longitude: lng,
      accuracy: accuracyM,
    },
    timestamp: timestamp ?? 1_700_000_000_000,
  };
}

function makeErr(code) {
  return { code };
}

// ---------------------------------------------------------------------------
// 1. Valid coordinates accepted
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(18.5204, 73.8567, 12, 1_700_000_000_000)], errors: [] });
  const svc = new LocationService({ enableHighAccuracy: true, timeoutMs: 5000, maximumAgeMs: 5000 });
  await svc.requestPermission();
  report(
    "1. valid coordinates accepted",
    svc.permission === "ACTIVE" &&
      svc.position.lat === 18.5204 &&
      svc.position.lng === 73.8567 &&
      svc.position.accuracyM === 12 &&
      svc.position.timestamp === 1_700_000_000_000
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 2. latitude < -90 rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(-90.5, 0, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "2. latitude < -90 rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 3. latitude > 90 rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(90.1, 0, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "3. latitude > 90 rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 4. longitude < -180 rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(0, -180.1, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "4. longitude < -180 rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 5. longitude > 180 rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(0, 180.1, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "5. longitude > 180 rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 6. NaN rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(NaN, 0, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "6. NaN latitude rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 7. Infinity rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(Infinity, 0, 5)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "7. Infinity latitude rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 8. negative accuracy rejected
// ---------------------------------------------------------------------------
{
  installMockGeolocation({ positions: [makePos(0, 0, -1)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "8. negative accuracy rejected",
    svc.permission === "ERROR" && svc.position === null
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 9. valid timestamp preserved (not replaced by Date.now())
// ---------------------------------------------------------------------------
{
  const ts = 1_650_000_000_000;
  installMockGeolocation({ positions: [makePos(10, 20, 8, ts)], errors: [] });
  const svc = new LocationService();
  await svc.requestPermission();
  report(
    "9. valid timestamp preserved",
    svc.position.timestamp === ts
  );
  uninstallMockGeolocation();
}

// ---------------------------------------------------------------------------
// 10. stale location detected
// ---------------------------------------------------------------------------
{
  const oldTs = 1_600_000_000_000;
  const freshMs = 5000;
  const svc = new LocationService({ freshMs });
  svc._permission = "ACTIVE";
  svc._position = { lat: 10, lng: 20, accuracyM: 8, timestamp: oldTs };
  report(
    "10. stale location detected",
    svc.isStale(Date.now()) === true &&
      svc.isFresh() === false
  );
}

// ---------------------------------------------------------------------------
// 11. fresh location detected
// ---------------------------------------------------------------------------
{
  const ts = 1_700_000_000_000;
  const freshMs = 5000;
  const svc = new LocationService({ freshMs });
  svc._permission = "ACTIVE";
  svc._position = { lat: 10, lng: 20, accuracyM: 8, timestamp: ts };
  report(
    "11. fresh location detected",
    svc.isFresh(ts + 1000) === true &&
      svc.isStale(ts + 1000) === false
  );
}
