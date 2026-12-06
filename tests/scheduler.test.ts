import { describe, expect, test } from "bun:test";
import { calculateCooldownMs, formatDuration, sampleBeta22 } from "../src/scheduler";

describe("scheduler", () => {
  test("sampleBeta22 returns median of 3 uniform samples", () => {
    const seq = [0.9, 0.2, 0.55];
    let idx = 0;
    const sample = sampleBeta22(() => seq[idx++] ?? 0.5);
    expect(sample).toBe(0.55);
  });

  test("calculateCooldownMs respects min and max bounds", () => {
    const minOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 0);
    const maxOnly = calculateCooldownMs({ cooldownMinHours: 2, cooldownMaxHours: 5 }, () => 1);

    expect(minOnly).toBe(2 * 3_600_000);
    expect(maxOnly).toBe(5 * 3_600_000);
  });

  test("calculateCooldownMs uses fixed cooldownHours when range is absent", () => {
    const ms = calculateCooldownMs({ cooldownHours: 2.5 });
    expect(ms).toBe(2.5 * 3_600_000);
  });

  test("formatDuration formats hours, minutes, and seconds cleanly", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(7_325_000)).toBe("2h 2m 5s");
  });
});
