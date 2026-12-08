import { useEffect, useState } from "react";
import type { HealthResponse, Job } from "@streamforge/shared";
import { fetchHealth, fetchJobs } from "./api";

type HealthState =
  | { kind: "loading" }
  | { kind: "ok"; health: HealthResponse }
  | { kind: "error" };

const STATUS_BADGE: Record<Job["status"], string> = {
  queued: "badge badge-queued",
  probing: "badge badge-processing",
  transcoding: "badge badge-processing",
  packaging: "badge badge-processing",
  completed: "badge badge-completed",
  failed: "badge badge-failed",
  cancelled: "badge badge-failed",
  dead: "badge badge-failed",
};

function ForgeIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-6 w-6"
      aria-hidden="true"
    >
      <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
    </svg>
  );
}

function HealthBadge({ state }: { state: HealthState }) {
  if (state.kind === "loading") {
    return (
      <span className="badge badge-queued">
        <span className="mr-1.5 h-2 w-2 animate-pulse rounded-full bg-muted-foreground" aria-hidden="true" />
        Checking API…
      </span>
    );
  }
  if (state.kind === "error") {
    return <span className="badge badge-failed">API unreachable</span>;
  }
  return <span className="badge badge-completed">API connected · v{state.health.version}</span>;
}

function ThemeToggle() {
  const [dark, setDark] = useState(
    () => document.documentElement.classList.contains("dark"),
  );

  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("sf-theme", next ? "dark" : "light");
    } catch {
      // storage unavailable — theme still applies for this session
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={dark}
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-foreground transition-colors duration-200 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      {dark ? (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
        </svg>
      ) : (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
    </button>
  );
}

export default function App() {
  const [health, setHealth] = useState<HealthState>({ kind: "loading" });
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [jobsError, setJobsError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const h = await fetchHealth();
        if (!cancelled) setHealth({ kind: "ok", health: h });
      } catch {
        if (!cancelled) setHealth({ kind: "error" });
      }
    };
    void poll();
    const id = setInterval(poll, 10_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const j = await fetchJobs();
        if (!cancelled) {
          setJobs(j);
          setJobsError(false);
        }
      } catch {
        if (!cancelled) setJobsError(true);
      }
    };
    void load();
    const id = setInterval(load, 15_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="text-primary" aria-hidden="true">
              <ForgeIcon />
            </span>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-foreground">
                StreamForge
              </h1>
              <p className="text-sm text-muted-foreground">
                Media processing service
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div aria-live="polite">
              <HealthBadge state={health} />
            </div>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
        <section aria-labelledby="jobs-heading">
          <div className="mb-6 flex items-end justify-between">
            <div>
              <h2
                id="jobs-heading"
                className="text-2xl font-bold tracking-tight text-foreground"
              >
                Transcode jobs
              </h2>
              <p className="mt-1 text-muted-foreground">
                Recent media processing jobs reported by the API.
              </p>
            </div>
            {jobs && (
              <span className="rounded-full bg-muted px-3 py-1 text-sm font-medium text-muted-foreground">
                {jobs.length} shown
              </span>
            )}
          </div>

          {jobsError && (
            <div className="rounded-xl border border-border bg-card p-6 text-muted-foreground shadow-[var(--shadow-md)]">
              Could not load jobs. Is the API running?
            </div>
          )}

          {!jobsError && jobs === null && (
            <div className="rounded-xl border border-border bg-card p-6 text-muted-foreground shadow-[var(--shadow-md)]">
              Loading jobs…
            </div>
          )}

          {!jobsError && jobs !== null && jobs.length === 0 && (
            <div className="rounded-xl border border-dashed border-border bg-card p-10 text-center">
              <p className="text-lg font-medium text-foreground">
                No jobs yet
              </p>
              <p className="mt-1 text-muted-foreground">
                Jobs appear here once videos are uploaded for transcoding.
              </p>
            </div>
          )}

          {!jobsError && jobs !== null && jobs.length > 0 && (
            <ul className="grid gap-4 sm:grid-cols-2">
              {jobs.map((job) => (
                <li
                  key={job.id}
                  className="rounded-xl border border-border bg-card p-5 shadow-[var(--shadow-md)] transition-all duration-200 hover:shadow-[var(--shadow-lg)]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <code className="truncate text-sm text-muted-foreground">
                      {job.id.slice(0, 8)}
                    </code>
                    <span className={STATUS_BADGE[job.status]}>
                      {job.status}
                    </span>
                  </div>
                  <p className="mt-3 truncate text-sm font-medium text-foreground">
                    {job.inputKey}
                  </p>
                  <div className="mt-3 flex items-center gap-3">
                    <div
                      className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                      aria-valuenow={job.progress ?? 0}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`Job ${job.id} progress`}
                    >
                      <div
                        className="h-full rounded-full bg-info transition-all duration-300"
                        style={{ width: `${job.progress ?? 0}%` }}
                      />
                    </div>
                    <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">
                      {job.progress ?? 0}%
                    </span>
                  </div>
                  {job.error && (
                    <p className="mt-2 text-xs text-destructive">{job.error}</p>
                  )}

                </li>
              ))}
            </ul>
          )}
        </section>
      </main>

      <footer className="border-t border-border bg-card">
        <div className="mx-auto max-w-5xl px-6 py-4 text-sm text-muted-foreground">
          StreamForge · transcode → adaptive HLS
        </div>
      </footer>
    </div>
  );
}
