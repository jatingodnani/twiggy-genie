import { describe, it, expect } from "vitest";
import { calculateEta, haversineKm } from "./eta.js";

describe("ETA calculation", () => {
  it("computes ~0 km for identical coordinates", () => {
    expect(haversineKm(12.9716, 77.5946, 12.9716, 77.5946)).toBeCloseTo(0, 5);
  });

  it("computes realistic distance within Bengaluru", () => {
    const d = haversineKm(12.9716, 77.5946, 13.04221, 77.61355);
    expect(d).toBeGreaterThan(7);
    expect(d).toBeLessThan(9);
  });

  it("returns ETA = prepMinutes + travelMinutes", () => {
    const eta = calculateEta(
      { lat: 13.04221, lng: 77.61355 },
      { lat: 12.9716, lng: 77.5946 },
      10
    );
    expect(eta.prepMinutes).toBe(10);
    expect(eta.travelMinutes).toBeGreaterThanOrEqual(5);
    expect(eta.etaMinutes).toBe(eta.prepMinutes + eta.travelMinutes);
  });
});
