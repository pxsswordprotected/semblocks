import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  PIPELINE_STAGES,
  RETRY_BASE_MS,
  beginRun,
  beginStage,
  completeStage,
  finishRun,
  getPipelineState,
  planNextRun,
  recoverInterruptedRun,
  retryBackoffMs,
  summarizeStageResult,
} from "./pipeline-state.ts";

const HOUR = 60 * 60 * 1000;

function createDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE pipeline_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      run_status TEXT NOT NULL DEFAULT 'idle',
      run_trigger TEXT, run_job_id TEXT, run_worker_id TEXT,
      run_started_at TEXT, run_finished_at TEXT,
      resume_stage INTEGER NOT NULL DEFAULT 0,
      current_stage INTEGER, reason TEXT, last_error TEXT,
      last_success_at TEXT, last_ingest_at TEXT, last_ingest_json TEXT,
      stages_json TEXT NOT NULL DEFAULT '{}',
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      retry_at TEXT, next_run_at TEXT,
      peak_rss_mb INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function begin(db: Database.Database, resumeFrom = 0, workerId = "w1") {
  beginRun(
    { trigger: "boot", jobId: "j1", workerId, resumeFrom },
    db,
  );
}

test("resume point advances per stage and wraps to 0 after the last", () => {
  const db = createDb();
  begin(db);
  for (let i = 0; i < PIPELINE_STAGES.length; i += 1) {
    beginStage(i, db);
    completeStage(i, { durationMs: 10, result: { processed: i } }, db);
    assert.equal(
      getPipelineState(db).resume_stage,
      (i + 1) % PIPELINE_STAGES.length,
    );
  }
  finishRun({ status: "ok" }, db);
  const state = getPipelineState(db);
  assert.equal(state.run_status, "ok");
  assert.equal(state.resume_stage, 0);
  assert.equal(state.stages["Embeddings"].summary.processed, 5);
});

test("a stage that never completes leaves the resume point on it", () => {
  const db = createDb();
  begin(db);
  completeStage(0, { durationMs: 1, result: {} }, db);
  completeStage(1, { durationMs: 1, result: {} }, db);
  beginStage(2, db);
  finishRun(
    { status: "interrupted", reason: "rate_limit", error: "429", retryCapMs: 6 * HOUR },
    db,
  );
  const state = getPipelineState(db);
  assert.equal(state.resume_stage, 2);
  assert.equal(state.run_status, "interrupted");
  assert.equal(state.reason, "rate_limit");
  assert.equal(state.consecutive_failures, 1);
  assert.ok(state.retry_at);
});

test("resuming keeps earlier stage records; a fresh run clears them", () => {
  const db = createDb();
  begin(db);
  completeStage(0, { durationMs: 1, result: { blocks: 3 } }, db);
  finishRun({ status: "failed", reason: "error", error: "x", retryCapMs: HOUR }, db);

  begin(db, 1);
  assert.ok(getPipelineState(db).stages["Ingest"]);
  begin(db, 0);
  assert.deepEqual(getPipelineState(db).stages, {});
});

test("recoverInterruptedRun marks a dead worker's run interrupted at its stage", () => {
  const db = createDb();
  begin(db, 0, "old-process");
  completeStage(0, { durationMs: 1, result: {} }, db);
  beginStage(1, db);

  assert.equal(recoverInterruptedRun("new-process", 6 * HOUR, db), true);
  const state = getPipelineState(db);
  assert.equal(state.run_status, "interrupted");
  assert.equal(state.reason, "process_restart");
  assert.equal(state.resume_stage, 1);
  assert.match(state.last_error ?? "", /OCR/);
  assert.equal(state.consecutive_failures, 1);
});

test("recoverInterruptedRun leaves the current process's own run alone", () => {
  const db = createDb();
  begin(db, 0, "same");
  assert.equal(recoverInterruptedRun("same", HOUR, db), false);
  assert.equal(getPipelineState(db).run_status, "running");
});

test("cancel does not count as a failure or schedule a retry", () => {
  const db = createDb();
  begin(db);
  finishRun({ status: "interrupted", reason: "cancelled", retryCapMs: HOUR }, db);
  const state = getPipelineState(db);
  assert.equal(state.consecutive_failures, 0);
  assert.equal(state.retry_at, null);
});

test("success resets failures and retry", () => {
  const db = createDb();
  begin(db);
  finishRun({ status: "failed", reason: "error", error: "x", retryCapMs: HOUR }, db);
  begin(db);
  finishRun({ status: "ok" }, db);
  const state = getPipelineState(db);
  assert.equal(state.consecutive_failures, 0);
  assert.equal(state.retry_at, null);
  assert.ok(state.last_success_at);
});

test("retryBackoffMs doubles from 15 minutes and is capped", () => {
  assert.equal(retryBackoffMs(0, 6 * HOUR), 0);
  assert.equal(retryBackoffMs(1, 6 * HOUR), RETRY_BASE_MS);
  assert.equal(retryBackoffMs(2, 6 * HOUR), 2 * RETRY_BASE_MS);
  assert.equal(retryBackoffMs(10, 6 * HOUR), 6 * HOUR);
});

test("planNextRun: boot delay, interval, and retry precedence", () => {
  const cfg = { intervalMs: 6 * HOUR, bootDelayMs: 30_000 };
  const now = Date.parse("2026-01-01T00:00:00Z");
  const okState = { run_status: "ok" as const, retry_at: null };
  assert.deepEqual(planNextRun(okState, now, cfg, true), {
    delayMs: 30_000,
    trigger: "boot",
  });
  assert.deepEqual(planNextRun(okState, now, cfg, false), {
    delayMs: 6 * HOUR,
    trigger: "interval",
  });

  const failed = {
    run_status: "interrupted" as const,
    retry_at: new Date(now + 20 * 60_000).toISOString(),
  };
  assert.deepEqual(planNextRun(failed, now, cfg, false), {
    delayMs: 20 * 60_000,
    trigger: "retry",
  });
  // Retry already due at boot still waits for the boot delay.
  const due = { run_status: "failed" as const, retry_at: new Date(now - 1000).toISOString() };
  assert.deepEqual(planNextRun(due, now, cfg, true), {
    delayMs: 30_000,
    trigger: "retry",
  });
});

test("summarizeStageResult keeps numbers and array lengths only", () => {
  assert.deepEqual(
    summarizeStageResult({ processed: 4, failed_channels: ["a", "b"], note: "x", nested: { n: 1 } }),
    { processed: 4, failed_channels: 2 },
  );
});
