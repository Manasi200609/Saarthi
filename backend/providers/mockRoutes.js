/**
 * Deterministic mock route provider (P5). Clearly labelled isMock: true so no
 * one mistakes synthetic routes for real walking directions. It generates
 * simple deterministic walking routes from the SUPPLIED origin/destination -
 * never from any built-in geographic knowledge.
 *
 * Deterministic behavior:
 *   - distanceM = walking-style pseudo-distance derived from the coordinate
 *     deltas (deterministic per pair; NOT claimed to be a real-world route)
 *   - durationS = distanceM / 1.2 m/s walking pace, rounded
 *   - steps: two deterministic steps whose distances sum to distanceM
 *   - geometry: array of [origin, mid, destination] pairs (validated by P1)
 *
 * Sentinel inputs give tests deterministic hooks (same style as
 * mockPlaces.js):
 *   destination.lat === 0 && destination.lng === 0  -> NO_ROUTE (null)
 *   origin.lat === 0 && origin.lng === 0            -> provider failure (throw)
 *
 * A real vendor adapter would map its vendor payload into the raw route
 * record shape documented in services/routePlanning.js.
 */
export class MockRouteProvider {
  constructor() {
    this.name = "mock-routes";
    this.isMock = true;
  }

  async getWalkingRoute({ origin, destination }) {
    if (origin.lat === 0 && origin.lng === 0) {
      throw new Error("mock route provider: simulated provider failure");
    }
    if (destination.lat === 0 && destination.lng === 0) {
      return null; // deterministic "no walking route exists"
    }
    if (destination.lat === 42 && destination.lng === 7) {
      // Sentinel for INVALID_PROVIDER_RESULT: a reachable-looking coordinate
      // pair whose route body violates the provider contract (not an object).
      return 42;
    }
    const dLat = Math.abs(destination.lat - origin.lat);
    const dLng = Math.abs(destination.lng - origin.lng);
    // Deterministic pseudo-walking distance from coordinate deltas. The mock
    // provider claims NO real-world accuracy: it exists so the selection
    // pipeline can be tested end to end without a vendor.
    const distanceM = Math.round(((dLat + dLng) * 111000) / 10) * 10;
    const durationS = Math.round(distanceM / 1.2);
    const mid = {
      lat: (origin.lat + destination.lat) / 2,
      lng: (origin.lng + destination.lng) / 2,
    };
    return {
      distanceM: distanceM,
      durationS: durationS,
      geometry: [
        [origin.lat, origin.lng],
        [mid.lat, mid.lng],
        [destination.lat, destination.lng],
      ],
      steps: [
        {
          instruction: "Head towards the destination",
          distanceM: Math.round(distanceM / 2),
          durationS: Math.round(durationS / 2),
        },
        {
          instruction: "Arrive at the destination",
          distanceM: distanceM - Math.round(distanceM / 2),
          durationS: durationS - Math.round(durationS / 2),
        },
      ],
    };
  }
}
