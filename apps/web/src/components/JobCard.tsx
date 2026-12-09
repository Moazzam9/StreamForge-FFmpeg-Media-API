import { useEffect, useState } from "react";
import type { Job } from "@streamforge/shared";
import { api, subscribeJobEvents, TERMINAL_JOB_STATUSES } from "../api";
import {
  Badge,
  Button,
  Card,
  jobBadgeTone,
  PlayIcon,
  RefreshIcon,
} from "./ui";

const ACTIVE = new Set(["queued", "probing", "transcoding", "packaging", "failed"]);

interface Props {
  job: Job;
  onUpdate: (id: string, patch: Partial<Job>) => void;
  onChanged: () => void;
  onPlay: (job: Job) => void;
}

/** One job card. Subscribes to SSE while the job is non-terminal. */
export function JobCard({ job, onUpdate, onChanged, onPlay }: Props) {
  const [busy, setBusy] = useState<"cancel" | "retry" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const live = !TERMINAL_JOB_STATUSES.has(job.status) && job.status !== "cancelled";

  useEffect(() => {
    if (!live) return;
    return subscribeJobEvents(job.id, (e) => {
      const patch: Partial<Job> = {};
      if (e.status) patch.status = e.status as Job["status"];
      if (e.progress !== null) patch.progress = e.progress;
      if (e.message !== null) patch.error = e.message;
      onUpdate(job.id, patch);
    });
    // Resubscribe only when the job id changes or the job goes terminal.
  }, [job.id, live, onUpdate]);

  const act = async (kind: "cancel" | "retry") => {
    setBusy(kind);
    setActionError(null);
    try {
      const updated =
        kind === "cancel" ? await api.cancelJob(job.id) : await api.retryJob(job.id);
      onUpdate(job.id, updated);
      onChanged();
    } catch {
      setActionError(`Could not ${kind} this job.`);
    } finally {
      setBusy(null);
    }
  };

  const pct = job.progress ?? 0;
  const canCancel = ACTIVE.has(job.status);
  const canRetry = ["failed", "dead", "cancelled"].includes(job.status);

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">
            {job.inputKey.split("/").pop()}
          </p>
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">
            {job.id.slice(0, 8)}
          </p>
        </div>
        <Badge tone={jobBadgeTone(job.status)}>{job.status}</Badge>
      </div>

      <div
        className="h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Job ${job.id} progress`}
      >
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            job.status === "completed" ? "bg-success" : "bg-info"
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span aria-live="polite">
          {job.status === "completed"
            ? "Ready to play"
            : job.status === "failed"
              ? "Retry pending"
              : job.progress !== null
                ? `${Math.round(pct)}%`
                : "Waiting…"}
        </span>
        <span className="tabular-nums">{Math.round(pct)}%</span>
      </div>

      {job.error && (
        <p className="line-clamp-2 text-xs text-destructive" title={job.error}>
          {job.error}
        </p>
      )}
      {actionError && <p className="text-xs text-destructive">{actionError}</p>}

      <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
        {job.status === "completed" && (
          <Button variant="primary" className="px-3 py-1.5 text-xs" onClick={() => onPlay(job)}>
            <PlayIcon className="h-3.5 w-3.5" /> Play
          </Button>
        )}
        {canRetry && (
          <Button
            variant="secondary"
            className="px-3 py-1.5 text-xs"
            disabled={busy !== null}
            onClick={() => void act("retry")}
          >
            <RefreshIcon /> Retry
          </Button>
        )}
        {canCancel && (
          <Button
            variant="ghost"
            className="px-3 py-1.5 text-xs text-destructive hover:bg-destructive/10"
            disabled={busy !== null}
            onClick={() => void act("cancel")}
          >
            Cancel
          </Button>
        )}
      </div>
    </Card>
  );
}
