// Unattended sync scheduler, started once per server process from
// instrumentation.ts. Runs the full pipeline shortly after boot, then every
// AUTO_SYNC_INTERVAL_HOURS. A failed, partial or interrupted run is retried
// with backoff and resumes at the first unfinished stage (see
// pipeline-state.ts).
import { getConfiguredArenaProfile, getLatestIndexedArenaProfile } from "./profile-config.ts";
import { readAutoSyncConfig, type AutoSyncConfig } from "./auto-sync-config.ts";
import { runJobAndWait } from "./job-runner.ts";
import { abandonOrphanedActiveJobs, createJob } from "./jobs.ts";
import {
  PIPELINE_STAGES,
  getPipelineState,
  planNextRun,
  recoverInterruptedRun,
  setNextRun,
  type PipelineTrigger,
} from "./pipeline-state.ts";
import { getServerInstanceId } from "./server-instance.ts";

type SchedulerGlobal = typeof globalThis & {
  __aresearchAutoSyncStarted?: boolean;
};

export function startAutoSync(
  env: Record<string, string | undefined> = process.env,
): void {
  const cfg = readAutoSyncConfig(env);
  if (!cfg.enabled) return;

  const g = globalThis as SchedulerGlobal;
  if (g.__aresearchAutoSyncStarted) return;
  g.__aresearchAutoSyncStarted = true;

  const username =
    getConfiguredArenaProfile(env)?.username ??
    getLatestIndexedArenaProfile()?.username;
  if (!username) {
    console.warn("[auto-sync] disabled: no ARENA_PROFILE_SLUG or indexed profile");
    return;
  }

  const dedupeKey = `sync_full:${username}`;
  abandonOrphanedActiveJobs({ dedupeKey, ownerId: getServerInstanceId() });
  if (recoverInterruptedRun(getServerInstanceId(), cfg.intervalMs)) {
    const state = getPipelineState();
    console.warn(
      `[auto-sync] previous run was interrupted; resuming at ${PIPELINE_STAGES[state.resume_stage]}`,
    );
  }

  scheduleNext(cfg, dedupeKey, true);
}

function scheduleNext(
  cfg: AutoSyncConfig,
  dedupeKey: string,
  atBoot: boolean,
): void {
  const plan = planNextRun(getPipelineState(), Date.now(), cfg, atBoot);
  setNextRun(new Date(Date.now() + plan.delayMs).toISOString());
  console.log(
    `[auto-sync] next ${plan.trigger} run in ${Math.round(plan.delayMs / 1000)}s`,
  );
  setTimeout(() => void tick(cfg, dedupeKey, plan.trigger), plan.delayMs);
}

async function tick(
  cfg: AutoSyncConfig,
  dedupeKey: string,
  trigger: Exclude<PipelineTrigger, "manual">,
): Promise<void> {
  try {
    const { job, created } = createJob({
      jobType: "sync_full",
      dedupeKey,
      progressTotal: PIPELINE_STAGES.length,
    });
    if (created) {
      console.log(`[auto-sync] ${trigger} run started (job ${job.id})`);
      await runJobAndWait(job.id, { trigger });
    } else {
      console.log("[auto-sync] a sync is already running; skipping this tick");
    }
  } catch (err) {
    console.error("[auto-sync] tick failed:", err);
  } finally {
    scheduleNext(cfg, dedupeKey, false);
  }
}
