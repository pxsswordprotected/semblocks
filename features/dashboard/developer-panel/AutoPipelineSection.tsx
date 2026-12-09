"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { PipelineStatusResponse } from "@/lib/pipeline-status";
import { StatRow } from "./StatRow";

const IDLE_POLL_MS = 15_000;
const RUNNING_POLL_MS = 3_000;

const REASON_LABELS: Record<string, string> = {
  rate_limit: "Rate limited",
  process_restart: "Process stopped (likely out of memory or redeploy)",
  cancelled: "Cancelled",
  channel_fetch_failed: "Some channels failed to fetch",
  error: "Error",
};

type ApiError = { error: string };

export function AutoPipelineSection() {
  const [status, setStatus] = useState<PipelineStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = status?.state.run_status === "running";

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    async function load() {
      try {
        const res = await fetch("/api/pipeline/status", {
          signal: controller.signal,
        });
        const body = (await res.json()) as PipelineStatusResponse | ApiError;
        if (cancelled) return;
        if ("error" in body) throw new Error(body.error);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setStatus(body);
        setError(null);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      }
    }

    void load();
    const id = window.setInterval(
      () => void load(),
      running ? RUNNING_POLL_MS : IDLE_POLL_MS,
    );
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(id);
    };
  }, [running]);

  if (!status) {
    return (
      <p className={cn("text-sm leading-5", error ? "text-error" : "text-black/50")}>
        {error ? `Couldn't load pipeline status: ${error}` : "Loading pipeline status…"}
      </p>
    );
  }

  const { state, config, stage_names: stageNames, memory } = status;
  const nowMs = Date.now();
  const unhealthy = ["failed", "interrupted", "partial"].includes(state.run_status);
  const ingest = state.last_ingest;
  const resumeAt = state.resume_stage > 0 ? stageNames[state.resume_stage] : null;

  return (
    <div className="flex flex-col gap-2 text-sm">
      <StatRow
        label="Auto sync"
        value={
          config.enabled ? `On · every ${formatHours(config.interval_hours)}` : "Off"
        }
      />
      <StatRow
        label="Status"
        value={statusLabel(status)}
        urgent={unhealthy}
      />
      {config.enabled ? (
        <StatRow
          label="Next run"
          value={
            running
              ? "In progress"
              : state.next_run_at
                ? `${formatRelative(state.next_run_at, nowMs)}${
                    state.retry_at && unhealthy ? " (retry)" : ""
                  }`
                : "Not scheduled"
          }
          title={state.next_run_at ?? undefined}
        />
      ) : null}
      <StatRow
        label="Last run"
        value={
          state.run_started_at
            ? `${formatRelative(state.run_started_at, nowMs)} · ${state.run_trigger ?? "?"}${
                state.run_finished_at
                  ? ` · ${formatDuration(state.run_started_at, state.run_finished_at)}`
                  : ""
              }`
            : "Never"
        }
        title={state.run_started_at ?? undefined}
      />
      <StatRow
        label="Last success"
        value={
          state.last_success_at
            ? formatRelative(state.last_success_at, nowMs)
            : "Never"
        }
        title={state.last_success_at ?? undefined}
      />
      <StatRow
        label="Last ingest"
        value={
          state.last_ingest_at
            ? formatRelative(state.last_ingest_at, nowMs)
            : "Never"
        }
        title={state.last_ingest_at ?? undefined}
      />
      {ingest ? (
        <>
          <StatRow
            label="New blocks"
            value={`+${formatCount(ingest.new_blocks)}`}
          />
          <StatRow
            label="Fetched"
            value={`${formatCount(ingest.blocks)} blocks · ${formatCount(ingest.channels)} channels`}
          />
          <StatRow
            label="Failed channels"
            value={
              ingest.failed_channels.length === 0
                ? "0"
                : `${ingest.failed_channels.length}: ${ingest.failed_channels.slice(0, 3).join(", ")}`
            }
            urgent={ingest.failed_channels.length > 0}
          />
        </>
      ) : null}
      {resumeAt ? (
        <StatRow label="Resumes at" value={resumeAt} urgent />
      ) : null}
      {state.consecutive_failures > 0 ? (
        <StatRow
          label="Failures in a row"
          value={String(state.consecutive_failures)}
          urgent
        />
      ) : null}
      <StatRow
        label="Memory"
        value={`${memory.rss_mb} MB now · ${state.peak_rss_mb} MB peak / ${memory.total_mb} MB`}
        urgent={memory.total_mb > 0 && state.peak_rss_mb / memory.total_mb > 0.85}
      />

      {unhealthy && (state.reason || state.last_error) ? (
        <p className="rounded-base border border-stroke bg-white/25 px-2 py-1.5 text-xs leading-4 text-error">
          {state.reason ? (REASON_LABELS[state.reason] ?? state.reason) : null}
          {state.reason && state.last_error ? ": " : null}
          {state.last_error}
        </p>
      ) : null}

      <div>
        <h3 className="mt-1 mb-1 text-xs font-bold tracking-wide text-black/50 uppercase">
          Stages (last run)
        </h3>
        <ul className="flex flex-col gap-1">
          {stageNames.map((name, index) => {
            const record = state.stages[name];
            const current = running && state.current_stage === index;
            return (
              <li
                key={name}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <span
                  className={cn(
                    "text-black/50",
                    current && "font-bold text-neutral-800",
                  )}
                >
                  {name}
                </span>
                <span className="text-right text-black/60">
                  {current
                    ? (status.active_message ?? "running")
                    : record
                      ? `${formatRelative(record.finished_at, nowMs)} · ${formatMs(record.duration_ms)}`
                      : "—"}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

function statusLabel(status: PipelineStatusResponse): string {
  const { state, stage_names: stageNames } = status;
  switch (state.run_status) {
    case "running": {
      const stage =
        state.current_stage !== null ? stageNames[state.current_stage] : null;
      return stage ? `Running · ${stage}` : "Running";
    }
    case "ok":
      return "Healthy";
    case "partial":
      return "Partial";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
    default:
      return "Idle";
  }
}

const NUMBER_FORMATTER = new Intl.NumberFormat("en-US");

function formatCount(value: number): string {
  return NUMBER_FORMATTER.format(value);
}

function formatHours(hours: number): string {
  return hours === 1 ? "1 hour" : `${Number(hours.toFixed(2))} hours`;
}

function formatMs(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function formatDuration(startIso: string, endIso: string): string {
  return formatMs(Date.parse(endIso) - Date.parse(startIso));
}

function formatRelative(iso: string, nowMs: number): string {
  const diff = Date.parse(iso) - nowMs;
  if (!Number.isFinite(diff)) return iso;
  const abs = Math.abs(diff);
  const text =
    abs < 60_000
      ? "<1m"
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)}m`
        : abs < 86_400_000
          ? `${Math.floor(abs / 3_600_000)}h ${Math.round((abs % 3_600_000) / 60_000)}m`
          : `${Math.round(abs / 86_400_000)}d`;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}
