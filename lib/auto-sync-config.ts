// Env-driven settings for the unattended sync scheduler. Kept dependency-free
// so the job runner and the status API can read it without loading the
// scheduler.

export type AutoSyncConfig = {
  enabled: boolean;
  intervalMs: number;
  bootDelayMs: number;
};

const HOUR_MS = 60 * 60 * 1000;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readAutoSyncConfig(
  env: Record<string, string | undefined> = process.env,
): AutoSyncConfig {
  const flag = env.AUTO_SYNC_ENABLED?.trim().toLowerCase();
  return {
    enabled: flag === "1" || flag === "true",
    intervalMs: positiveNumber(env.AUTO_SYNC_INTERVAL_HOURS, 6) * HOUR_MS,
    bootDelayMs: positiveNumber(env.AUTO_SYNC_BOOT_DELAY_SECONDS, 30) * 1000,
  };
}
