// Read model for the dev panel's "Auto Pipeline" section.
import os from "node:os";
import { readAutoSyncConfig } from "./auto-sync-config.ts";
import { getJob } from "./jobs.ts";
import {
  PIPELINE_STAGES,
  currentRssMb,
  getPipelineState,
  type PipelineState,
} from "./pipeline-state.ts";

export type PipelineStatusResponse = {
  config: { enabled: boolean; interval_hours: number };
  state: PipelineState;
  stage_names: readonly string[];
  // Live progress message of the run in flight, if any.
  active_message: string | null;
  memory: { rss_mb: number; total_mb: number };
};

export function getPipelineStatus(): PipelineStatusResponse {
  const cfg = readAutoSyncConfig();
  const state = getPipelineState();
  const activeJob =
    state.run_status === "running" && state.run_job_id
      ? getJob(state.run_job_id)
      : null;
  return {
    config: {
      enabled: cfg.enabled,
      interval_hours: cfg.intervalMs / (60 * 60 * 1000),
    },
    state,
    stage_names: PIPELINE_STAGES,
    active_message: activeJob?.message ?? null,
    memory: {
      rss_mb: currentRssMb(),
      total_mb: Math.round(os.totalmem() / (1024 * 1024)),
    },
  };
}
