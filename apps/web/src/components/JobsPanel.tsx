import { useCallback, useEffect, useState } from "react";
import type { Job } from "@streamforge/shared";
import { api } from "../api";
import { EmptyState, FilmIcon } from "./ui";
import { JobCard } from "./JobCard";

interface Props {
  refreshKey: number;
  onPlay: (job: Job) => void;
}

/** Job list with per-card SSE live updates. */
export function JobsPanel({ refreshKey, onPlay }: Props) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.listJobs(50);
      setJobs(list);
      setError(null);
    } catch {
      setError("Could not load jobs.");
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(load, 30_000); // safety net; SSE drives live updates
    return () => clearInterval(id);
  }, [load, refreshKey]);

  const onUpdate = useCallback((id: string, patch: Partial<Job>) => {
    setJobs((prev) =>
      prev?.map((j) => (j.id === id ? { ...j, ...patch } : j)) ?? prev,
    );
  }, []);

  if (error) {
    return (
      <EmptyState
        icon={<FilmIcon />}
        title="Jobs unavailable"
        body={error}
      />
    );
  }
  if (jobs === null) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-muted-foreground">
        Loading jobs…
      </div>
    );
  }
  if (jobs.length === 0) {
    return (
      <EmptyState
        icon={<FilmIcon />}
        title="No transcode jobs yet"
        body="Upload a video above — progress appears here in real time."
      />
    );
  }

  return (
    <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Transcode jobs">
      {jobs.map((job) => (
        <li key={job.id}>
          <JobCard
            job={job}
            onUpdate={onUpdate}
            onChanged={load}
            onPlay={onPlay}
          />
        </li>
      ))}
    </ul>
  );
}
