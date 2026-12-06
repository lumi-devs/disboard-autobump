import { describe, expect, test } from "bun:test";
import { calculateCooldownMs, formatDuration, sampleBeta22 } from "../src/scheduler";

const HOUR_MS = 3_600_000;

describe("scheduler", () => {
  describe("sampleBeta22", () => {
    test("returns median of 3 uniform samples", () => {
      const seq = [0.9, 0.2, 0.55];
      let idx = 0;
      const sample = sampleBeta22(() => seq[idx++] ?? 0.5);
      expect(sample).toBe(0.55);
    });
  });

  describe("calculateCooldownMs", () => {
    test("respects min and max bounds across extreme rolls", () => {
      const minOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 0);
      const maxOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 1);

      expect(minOnly).toBe(2 * HOUR_MS);
      expect(maxOnly).toBe(5 * HOUR_MS);
    });

    test("interpolates within range using Beta(2, 2) median sample", () => {
      const seq = [0.1, 0.9, 0.5];
      let idx = 0;
      const ms = calculateCooldownMs(
        { cooldownMinHours: 2, cooldownMaxHours: 4 },
        () => seq[idx++] ?? 0.5,
      );

      expect(ms).toBe(3 * HOUR_MS);
    });

    test("returns exact minMs when min equals max", () => {
      const ms = calculateCooldownMs({ cooldownMinHours: 3, cooldownMaxHours: 3 }, () => 0.75);
      expect(ms).toBe(3 * HOUR_MS);
    });

    test("uses fixed cooldownHours when range is absent and defaults to 2h", () => {
      expect(calculateCooldownMs({ cooldownHours: 2.5 })).toBe(2.5 * HOUR_MS);
      expect(calculateCooldownMs({})).toBe(2 * HOUR_MS);
    });
  });

  describe("formatDuration", () => {
    test("formats hours, minutes, and seconds cleanly", () => {
      expect(formatDuration(0)).toBe("0s");
      expect(formatDuration(65_000)).toBe("1m 5s");
      expect(formatDuration(3_600_000)).toBe("1h 0m 0s");
      expect(formatDuration(7_325_000)).toBe("2h 2m 5s");
    });

    test("clamps negative durations to 0s and rounds to nearest second", () => {
      expect(formatDuration(-5_000)).toBe("0s");
      expect(formatDuration(1_499)).toBe("1s");
      expect(formatDuration(1_500)).toBe("2s");
    });
  });
});
