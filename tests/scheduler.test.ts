import { describe, expect, it } from "bun:test";
import { calculateCooldownMs, formatDuration, sampleBeta22 } from "../src/scheduler";

const HOUR_MS = 3_600_000;

describe("scheduler", () => {
  describe("sampleBeta22", () => {
    it("should return the median of 3 uniform samples when called", () => {
      const seq = [0.9, 0.2, 0.55];
      let idx = 0;

      const sample = sampleBeta22(() => seq[idx++] ?? 0.5);

      expect(sample).toBe(0.55);
    });
  });

  describe("calculateCooldownMs", () => {
    it("should return min and max bounds when rng produces 0 or 1", () => {
      const minOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 0);
      const maxOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 1);

      expect(minOnly).toBe(2 * HOUR_MS);
      expect(maxOnly).toBe(5 * HOUR_MS);
    });

    it("should interpolate within range when Beta(2, 2) median is sampled", () => {
      const seq = [0.1, 0.9, 0.5];
      let idx = 0;

      const ms = calculateCooldownMs(
        { cooldownMinHours: 2, cooldownMaxHours: 4 },
        () => seq[idx++] ?? 0.5,
      );

      expect(ms).toBe(3 * HOUR_MS);
    });

    it("should return exact minMs when cooldownMinHours equals cooldownMaxHours", () => {
      const ms = calculateCooldownMs({ cooldownMinHours: 3, cooldownMaxHours: 3 }, () => 0.75);

      expect(ms).toBe(3 * HOUR_MS);
    });

    it("should use fixed cooldownHours when range is absent", () => {
      expect(calculateCooldownMs({ cooldownHours: 2.5 })).toBe(2.5 * HOUR_MS);
    });

    it("should default to 2 hours when neither range nor cooldownHours is provided", () => {
      expect(calculateCooldownMs({})).toBe(2 * HOUR_MS);
    });
  });

  describe("formatDuration", () => {
    it("should format hours, minutes, and seconds when duration is non-negative", () => {
      expect(formatDuration(0)).toBe("0s");
      expect(formatDuration(65_000)).toBe("1m 5s");
      expect(formatDuration(3_600_000)).toBe("1h 0m 0s");
      expect(formatDuration(7_325_000)).toBe("2h 2m 5s");
    });

    it("should clamp negative durations to 0s when ms is below zero", () => {
      expect(formatDuration(-5_000)).toBe("0s");
    });

    it("should round to the nearest second when ms has sub-second remainder", () => {
      expect(formatDuration(1_499)).toBe("1s");
      expect(formatDuration(1_500)).toBe("2s");
    });
  });
});
