import {
  appendJobEvent,
  getJob,
  isJobCancelRequested,
  markJobCancelled,
  markJobFailed,
  markJobRunning,
  markJobSucceeded,
  updateJobProgress,
} from "./jobs.ts";
import { ArenaError, parseUserSlug } from "./arena.ts";
import { readAutoSyncConfig } from "./auto-sync-config.ts";
import { getDb } from "./db.ts";
import { ingestUser, type IngestResult } from "./ingest.ts";
import { ocrPendingImages } from "./ocr.ts";
import { extractPendingExternalContent } from "./external-content.ts";
import { extractPendingTranscripts } from "./transcripts.ts";
import { processChunks } from "./chunks.ts";
import { embedPendingBlocks } from "./embed-blocks.ts";
import {
  PIPELINE_STAGES,
  beginRun,
  beginStage,
  completeStage,
  finishRun,
  getPipelineState,
  recordIngest,
  sampleRss,
  type PipelineTrigger,
  type RunOutcome,
} from "./pipeline-state.ts";
import { getServerInstanceId } from "./server-instance.ts";
import type { JobRow } from "./job-types.ts";

const inFlight = new Set<string>();

class JobCancelledError extends Error {
  constructor() {
    super("Job cancelled");
    this.name = "JobCancelledError";
  }
}

function parseSyncUser(job: JobRow): string {
  const prefix = "sync_full:";
  if (!job.dedupe_key?.startsWith(prefix)) {
    throw new Error("sync_full job is missing user scope");
  }
  return parseUserSlug(job.dedupe_key.slice(prefix.length));
}

function ocrLimit(job: JobRow): number {
  return Math.max(1, Math.min(500, job.progress_total ?? 500));
}

async function throwIfCancelled(jobId: string): Promise<void> {
  if (isJobCancelRequested(jobId)) throw new JobCancelledError();
}

async function runStage<T>(
  jobId: string,
  stageIndex: number,
  stageName: string,
  run: () => Promise<T>,
): Promise<T> {
  await throwIfCancelled(jobId);
  updateJobProgress(jobId, {
    progressCurrent: stageIndex,
    message: `${stageName} running`,
  });
  appendJobEvent(jobId, "info", "stage_started", `${stageName} started`, {
    stage: stageName,
  });
  const result = await run();
  updateJobProgress(jobId, {
    progressCurrent: stageIndex + 1,
    message: `${stageName} complete`,
  });
  appendJobEvent(jobId, "info", "stage_finished", `${stageName} complete`, {
    stage: stageName,
    result,
  });
  return result;
}

async function runOcrJob(job: JobRow) {
  const limit = ocrLimit(job);
  updateJobProgress(job.id, {
    progressTotal: limit,
    message: `OCR queued for up to ${limit} images`,
  });
  const result = await ocrPendingImages({
    limit,
    rebuild: false,
    shouldCancel: () => isJobCancelRequested(job.id),
    onProgress: (progress) => {
      updateJobProgress(job.id, {
        progressCurrent: progress.completed,
        progressTotal: progress.total,
        message: `OCR ${progress.completed}/${progress.total} processed=${progress.processed} errors=${progress.errors}`,
      });
    },
  });

  if (isJobCancelRequested(job.id)) {
    markJobCancelled(job.id, result, "OCR cancelled");
    appendJobEvent(job.id, "warn", "cancelled", "OCR cancelled", result);
    return;
  }

  markJobSucceeded(
    job.id,
    result,
    `OCR complete processed=${result.processed} errors=${result.errors}`,
  );
  appendJobEvent(job.id, "info", "finished", "OCR complete", result);
}

const RSS_SAMPLE_MS = 5_000;

async function runFullSyncJob(job: JobRow, trigger: PipelineTrigger) {
  const username = parseSyncUser(job);
  const retryCapMs = readAutoSyncConfig().intervalMs;
  // Only unattended runs resume. A manual sync always starts at ingest so
  // "Sync new blocks" picks up new Are.na content.
  const resumeFrom =
    trigger === "manual" ? 0 : getPipelineState().resume_stage;
  beginRun({
    trigger,
    jobId: job.id,
    workerId: getServerInstanceId(),
    resumeFrom,
  });
  updateJobProgress(job.id, {
    progressCurrent: resumeFrom,
    progressTotal: PIPELINE_STAGES.length,
    message:
      resumeFrom > 0
        ? `Resuming sync for ${username} at ${PIPELINE_STAGES[resumeFrom]}`
        : `Sync starting for ${username}`,
  });
  if (resumeFrom > 0) {
    appendJobEvent(
      job.id,
      "info",
      "resumed",
      `Resuming at ${PIPELINE_STAGES[resumeFrom]}`,
      { trigger, resume_stage: resumeFrom },
    );
  }

  const results: Record<string, unknown> = { profile: { username } };
  const stages: Array<[key: string, run: () => Promise<unknown>]> = [
    [
      "ingest",
      async () => {
        const blocksBefore = countBlocks();
        const ingest = await ingestUser(username);
        recordIngest({
          channels: ingest.channel_count,
          blocks: ingest.block_count,
          new_blocks: Math.max(0, countBlocks() - blocksBefore),
          failed_channels: ingest.failed_channels,
        });
        return ingest;
      },
    ],
    [
      "ocr",
      () =>
        ocrPendingImages({
          limit: 500,
          rebuild: false,
          shouldCancel: () => isJobCancelRequested(job.id),
          onProgress: (progress) => {
            updateJobProgress(job.id, {
              progressCurrent: 1,
              progressTotal: PIPELINE_STAGES.length,
              message: `OCR ${progress.completed}/${progress.total} processed=${progress.processed} errors=${progress.errors}`,
            });
          },
        }),
    ],
    ["external_content", () => extractPendingExternalContent({ rebuild: false })],
    ["transcripts", () => extractPendingTranscripts({ rebuild: false })],
    ["chunks", () => processChunks({ rebuild: false })],
    ["embeddings", () => embedPendingBlocks({ rebuild: false })],
  ];

  const rssTimer = setInterval(() => sampleRss(), RSS_SAMPLE_MS);
  try {
    for (const [index, [key, run]] of stages.entries()) {
      const name = PIPELINE_STAGES[index];
      if (index < resumeFrom) {
        appendJobEvent(job.id, "info", "stage_skipped", `${name} skipped (already done before interruption)`, {
          stage: name,
        });
        continue;
      }
      beginStage(index);
      const startedAt = Date.now();
      results[key] = await runStage(job.id, index, name, run);
      // A stage that returned early because of a cancel did not finish.
      if (isJobCancelRequested(job.id)) throw new JobCancelledError();
      completeStage(index, {
        durationMs: Date.now() - startedAt,
        result: results[key],
      });
    }
  } catch (err) {
    finishRun(classifyFailure(err, job.id, retryCapMs));
    throw err;
  } finally {
    clearInterval(rssTimer);
  }

  if (isJobCancelRequested(job.id)) {
    finishRun({ status: "interrupted", reason: "cancelled", retryCapMs });
    markJobCancelled(job.id, results, "Sync cancelled");
    appendJobEvent(job.id, "warn", "cancelled", "Sync cancelled", results);
    return;
  }

  const failedChannels =
    (results.ingest as IngestResult | undefined)?.failed_channels ?? [];
  if (failedChannels.length > 0) {
    // Everything fetched was still enriched above; the retry re-runs ingest
    // (resume point is back at stage 0) for the channels that failed.
    finishRun({
      status: "partial",
      reason: "channel_fetch_failed",
      error: `Could not fetch ${failedChannels.length} channel(s): ${failedChannels.slice(0, 5).join(", ")}`,
      retryCapMs,
    });
    appendJobEvent(job.id, "warn", "partial", "Some channels failed to fetch", {
      failed_channels: failedChannels,
    });
  } else {
    finishRun({ status: "ok" });
  }

  if (resumeFrom > 0) results.resumed_from = PIPELINE_STAGES[resumeFrom];
  markJobSucceeded(job.id, results, `Sync complete for ${username}`);
  appendJobEvent(job.id, "info", "finished", "Sync complete", results);
}

function countBlocks(): number {
  const row = getDb().prepare(`SELECT COUNT(*) AS n FROM blocks`).get() as {
    n: number;
  };
  return row.n;
}

function classifyFailure(
  err: unknown,
  jobId: string,
  retryCapMs: number,
): RunOutcome {
  if (err instanceof JobCancelledError || isJobCancelRequested(jobId)) {
    return { status: "interrupted", reason: "cancelled", retryCapMs };
  }
  const error = err instanceof Error ? err.message : String(err);
  if (err instanceof ArenaError && err.status === 429) {
    return { status: "interrupted", reason: "rate_limit", error, retryCapMs };
  }
  return { status: "failed", reason: "error", error, retryCapMs };
}

async function runJob(jobId: string, opts: StartJobOptions): Promise<void> {
  const initial = getJob(jobId);
  if (!initial) throw new Error(`Job not found: ${jobId}`);
  if (initial.status !== "queued") return;

  inFlight.add(jobId);
  try {
    const running = markJobRunning(jobId, getServerInstanceId(), "Starting");
    if (!running || running.status !== "running") return;
    appendJobEvent(jobId, "info", "claimed", "Job runner started");

    if (isJobCancelRequested(jobId)) throw new JobCancelledError();

    if (running.job_type === "ocr") await runOcrJob(running);
    else if (running.job_type === "sync_full") {
      await runFullSyncJob(running, opts.trigger ?? "manual");
    } else throw new Error(`Unsupported job type: ${running.job_type}`);
  } catch (err) {
    if (err instanceof JobCancelledError || isJobCancelRequested(jobId)) {
      markJobCancelled(jobId, null, "Cancelled");
      appendJobEvent(jobId, "warn", "cancelled", "Job cancelled");
    } else {
      markJobFailed(jobId, err);
      appendJobEvent(
        jobId,
        "error",
        "failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  } finally {
    inFlight.delete(jobId);
  }
}

export type StartJobOptions = { trigger?: PipelineTrigger };

function recordUnhandledJobError(jobId: string, err: unknown): void {
  markJobFailed(jobId, err);
  appendJobEvent(
    jobId,
    "error",
    "failed",
    err instanceof Error ? err.message : String(err),
  );
  inFlight.delete(jobId);
}

export function startJob(jobId: string, opts: StartJobOptions = {}): boolean {
  if (inFlight.has(jobId)) return false;
  void runJob(jobId, opts).catch((err) => recordUnhandledJobError(jobId, err));
  return true;
}

// Same as startJob, but resolves once the job has finished (any outcome).
export async function runJobAndWait(
  jobId: string,
  opts: StartJobOptions = {},
): Promise<void> {
  if (inFlight.has(jobId)) return;
  await runJob(jobId, opts).catch((err) => recordUnhandledJobError(jobId, err));
}
