import type { AppConfig } from "./config";

const MS_PER_HOUR = 3_600_000;

/**
 * Samples from Beta(2, 2) using the median of 3 i.i.d. Uniform(0, 1) draws.
 * The 2nd order statistic of 3 uniform variables has exact PDF 6x(1 - x) = Beta(2, 2).
 */
export function sampleBeta22(rng: () => number = Math.random): number {
  const samples = [rng(), rng(), rng()].sort((a, b) => a - b);
  return samples[1] ?? 0.5;
}

export function calculateCooldownMs(
  config: Pick<AppConfig, "cooldownHours" | "cooldownMinHours" | "cooldownMaxHours">,
  rng: () => number = Math.random,
): number {
  const { cooldownHours, cooldownMinHours, cooldownMaxHours } = config;
  if (cooldownMinHours === undefined || cooldownMaxHours === undefined) {
    return Math.round((cooldownHours ?? 2) * MS_PER_HOUR);
  }

  const minMs = Math.round(cooldownMinHours * MS_PER_HOUR);
  const maxMs = Math.round(cooldownMaxHours * MS_PER_HOUR);
  if (minMs >= maxMs) return minMs;

  return Math.min(minMs + Math.round(sampleBeta22(rng) * (maxMs - minMs)), maxMs);
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}
