// Durable state for the unattended sync pipeline. One row (id = 1) records
// the run in flight, the first stage still to run (resume point), retry
// backoff, and the metrics the dev panel shows. Written from the job runner
// and the auto-sync scheduler; read by /api/pipeline/status.
import type Database from "better-sqlite3";
import { getDb } from "./db.ts";

type Db = Database.Database;

export const PIPELINE_STAGES = [
  "Ingest",
  "OCR",
  "External content",
  "Transcripts",
  "Chunks",
  "Embeddings",
] as const;

export type PipelineTrigger = "boot" | "interval" | "retry" | "manual";
export type PipelineRunStatus =
  | "idle"
  | "running"
  | "ok"
  | "partial"
  | "failed"
  | "interrupted";
export type PipelineReason =
  | "rate_limit"
  | "process_restart"
  | "cancelled"
  | "channel_fetch_failed"
  | "error";

export type PipelineStageRecord = {
  finished_at: string;
  duration_ms: number;
  rss_mb: number;
  summary: Record<string, number>;
};

export type PipelineIngestSnapshot = {
  channels: number;
  blocks: number;
  new_blocks: number;
  failed_channels: string[];
};

export type PipelineState = {
  run_status: PipelineRunStatus;
  run_trigger: PipelineTrigger | null;
  run_job_id: string | null;
  run_worker_id: string | null;
  run_started_at: string | null;
  run_finished_at: string | null;
  // Index into PIPELINE_STAGES of the first stage not yet completed.
  // 0 when the last run finished (or none ran).
  resume_stage: number;
  current_stage: number | null;
  reason: PipelineReason | null;
  last_error: string | null;
  last_success_at: string | null;
  last_ingest_at: string | null;
  last_ingest: PipelineIngestSnapshot | null;
  stages: Record<string, PipelineStageRecord>;
  consecutive_failures: number;
  retry_at: string | null;
  next_run_at: string | null;
  peak_rss_mb: number;
  updated_at: string;
};

type StateRow = Omit<PipelineState, "last_ingest" | "stages"> & {
  last_ingest_json: string | null;
  stages_json: string;
};

export const RETRY_BASE_MS = 15 * 60 * 1000;

function dbOrDefault(db?: Db): Db {
  return db ?? getDb();
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureRow(db: Db): void {
  db.prepare(
    `INSERT OR IGNORE INTO pipeline_state (id, updated_at) VALUES (1, ?)`,
  ).run(nowIso());
}

export function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

export function getPipelineState(db?: Db): PipelineState {
  const store = dbOrDefault(db);
  ensureRow(store);
  const row = store
    .prepare(`SELECT * FROM pipeline_state WHERE id = 1`)
    .get() as StateRow;
  const { last_ingest_json, stages_json, ...rest } = row;
  return {
    ...(rest as Omit<StateRow, "last_ingest_json" | "stages_json">),
    last_ingest: last_ingest_json
      ? (JSON.parse(last_ingest_json) as PipelineIngestSnapshot)
      : null,
    stages: JSON.parse(stages_json) as Record<string, PipelineStageRecord>,
  };
}

// Start (or resume) a run. `resumeFrom` > 0 keeps the stage records of the
// interrupted run; 0 starts clean.
export function beginRun(
  opts: {
    trigger: PipelineTrigger;
    jobId: string;
    workerId: string;
    resumeFrom: number;
  },
  db?: Db,
): void {
  const store = dbOrDefault(db);
  ensureRow(store);
  const ts = nowIso();
  store
    .prepare(
      `UPDATE pipeline_state
          SET run_status = 'running', run_trigger = ?, run_job_id = ?,
              run_worker_id = ?, run_started_at = ?, run_finished_at = NULL,
              resume_stage = ?, current_stage = NULL, reason = NULL,
              last_error = NULL, retry_at = NULL, next_run_at = NULL,
              peak_rss_mb = ?,
              stages_json = CASE WHEN ? > 0 THEN stages_json ELSE '{}' END,
              updated_at = ?
        WHERE id = 1`,
    )
    .run(
      opts.trigger,
      opts.jobId,
      opts.workerId,
      ts,
      opts.resumeFrom,
      currentRssMb(),
      opts.resumeFrom,
      ts,
    );
}

export function beginStage(index: number, db?: Db): void {
  dbOrDefault(db)
    .prepare(
      `UPDATE pipeline_state SET current_stage = ?, updated_at = ? WHERE id = 1`,
    )
    .run(index, nowIso());
}

// Top-level numeric fields of a stage result (arrays become their length) so
// the stage record stays small whatever the stage returns.
export function summarizeStageResult(result: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!result || typeof result !== "object") return out;
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (Array.isArray(value)) out[key] = value.length;
  }
  return out;
}

// Fold the current process RSS into the run's peak. Called on a timer during
// a run so spikes inside a long stage are caught, not just stage boundaries.
export function sampleRss(db?: Db): void {
  dbOrDefault(db)
    .prepare(
      `UPDATE pipeline_state SET peak_rss_mb = MAX(peak_rss_mb, ?) WHERE id = 1`,
    )
    .run(currentRssMb());
}

// Mark a stage done and advance the resume point past it.
export function completeStage(
  index: number,
  opts: { durationMs: number; result: unknown },
  db?: Db,
): void {
  const store = dbOrDefault(db);
  const state = getPipelineState(store);
  const rss = currentRssMb();
  const stages = {
    ...state.stages,
    [PIPELINE_STAGES[index]]: {
      finished_at: nowIso(),
      duration_ms: opts.durationMs,
      rss_mb: rss,
      summary: summarizeStageResult(opts.result),
    } satisfies PipelineStageRecord,
  };
  store
    .prepare(
      `UPDATE pipeline_state
          SET resume_stage = ?, current_stage = NULL, stages_json = ?,
              peak_rss_mb = MAX(peak_rss_mb, ?), updated_at = ?
        WHERE id = 1`,
    )
    .run(
      (index + 1) % PIPELINE_STAGES.length,
      JSON.stringify(stages),
      rss,
      nowIso(),
    );
}

export function recordIngest(
  snapshot: PipelineIngestSnapshot,
  db?: Db,
): void {
  const ts = nowIso();
  dbOrDefault(db)
    .prepare(
      `UPDATE pipeline_state
          SET last_ingest_at = ?, last_ingest_json = ?, updated_at = ?
        WHERE id = 1`,
    )
    .run(ts, JSON.stringify(snapshot), ts);
}

// min(cap, 15min * 2^(failures - 1)); 0 failures means no backoff.
export function retryBackoffMs(failures: number, capMs: number): number {
  if (failures <= 0) return 0;
  return Math.min(capMs, RETRY_BASE_MS * 2 ** (failures - 1));
}

export type RunOutcome =
  | { status: "ok" }
  | {
      status: "partial" | "failed" | "interrupted";
      reason: PipelineReason;
      error?: string | null;
      // Upper bound for the retry delay (the auto-sync interval).
      retryCapMs: number;
    };

// Close out the run. Failures bump the consecutive-failure counter and set
// retry_at; a user cancel does neither. resume_stage is left as the stages
// recorded it so the next auto run continues from the unfinished stage.
export function finishRun(outcome: RunOutcome, db?: Db): void {
  const store = dbOrDefault(db);
  ensureRow(store);
  const ts = nowIso();

  if (outcome.status === "ok") {
    store
      .prepare(
        `UPDATE pipeline_state
            SET run_status = 'ok', run_finished_at = ?, last_success_at = ?,
                resume_stage = 0, current_stage = NULL, reason = NULL,
                last_error = NULL, consecutive_failures = 0, retry_at = NULL,
                updated_at = ?
          WHERE id = 1`,
      )
      .run(ts, ts, ts);
    return;
  }

  const cancelled = outcome.reason === "cancelled";
  const failures =
    getPipelineState(store).consecutive_failures + (cancelled ? 0 : 1);
  const retryAt = cancelled
    ? null
    : new Date(Date.now() + retryBackoffMs(failures, outcome.retryCapMs)).toISOString();
  store
    .prepare(
      `UPDATE pipeline_state
          SET run_status = ?, run_finished_at = ?, reason = ?, last_error = ?,
              current_stage = NULL, consecutive_failures = ?, retry_at = ?,
              updated_at = ?
        WHERE id = 1`,
    )
    .run(
      outcome.status,
      ts,
      outcome.reason,
      outcome.error ?? null,
      failures,
      retryAt,
      ts,
    );
}

// Called at boot. A row still marked running belongs to a process that no
// longer exists (OOM kill, deploy, crash): close it as interrupted so the
// scheduler resumes it, counting it as a failure so crash loops back off.
export function recoverInterruptedRun(
  currentWorkerId: string,
  retryCapMs: number,
  db?: Db,
): boolean {
  const store = dbOrDefault(db);
  const state = getPipelineState(store);
  if (state.run_status !== "running") return false;
  if (state.run_worker_id === currentWorkerId) return false;
  finishRun(
    {
      status: "interrupted",
      reason: "process_restart",
      error: `Process stopped during ${
        PIPELINE_STAGES[state.current_stage ?? state.resume_stage] ?? "pipeline"
      } (out of memory, crash, or redeploy).`,
      retryCapMs,
    },
    store,
  );
  return true;
}

export function setNextRun(iso: string | null, db?: Db): void {
  const store = dbOrDefault(db);
  ensureRow(store);
  store
    .prepare(
      `UPDATE pipeline_state SET next_run_at = ?, updated_at = ? WHERE id = 1`,
    )
    .run(iso, nowIso());
}

export type NextRunPlan = {
  delayMs: number;
  trigger: Exclude<PipelineTrigger, "manual">;
};

// When the scheduler should fire next. A pending retry (failed, partial or
// interrupted run) wins over the normal cadence; at boot the run is never
// sooner than `bootDelayMs` so the server can finish starting.
export function planNextRun(
  state: Pick<PipelineState, "run_status" | "retry_at">,
  nowMs: number,
  cfg: { intervalMs: number; bootDelayMs: number },
  atBoot: boolean,
): NextRunPlan {
  const retryAtMs = state.retry_at ? Date.parse(state.retry_at) : NaN;
  if (state.run_status !== "ok" && Number.isFinite(retryAtMs)) {
    const floor = atBoot ? cfg.bootDelayMs : 0;
    return { delayMs: Math.max(floor, retryAtMs - nowMs), trigger: "retry" };
  }
  if (atBoot) return { delayMs: cfg.bootDelayMs, trigger: "boot" };
  return { delayMs: cfg.intervalMs, trigger: "interval" };
}
