import { useCallback, useEffect, useState } from "react";
import type { Job } from "@streamforge/shared";
import { AuthProvider, useAuth } from "./auth";
import { api, subscribeJobEvents, TERMINAL_JOB_STATUSES } from "./api";
import { useHashRoute, navigate } from "./router";
import { AuthPage } from "./components/AuthPage";
import { LandingPage } from "./components/LandingPage";
import { ThemeToggle } from "./components/ThemeToggle";
import { UploadZone } from "./components/UploadZone";
import { JobsPanel } from "./components/JobsPanel";
import { MediaLibrary } from "./components/MediaLibrary";
import { Player } from "./components/Player";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  ForgeIcon,
  jobBadgeTone,
  LogoutIcon,
  RefreshIcon,
  Spinner,
} from "./components/ui";

type ApiHealth = "ok" | "down" | "slow";

/** Routes that require an authenticated session. */
const PROTECTED_ROUTE = /^\/(dashboard|media|jobs)(\/|$)/;

function Shell() {
  const { session, logout, config } = useAuth();
  const route = useHashRoute();
  const [health, setHealth] = useState<ApiHealth>("ok");
  const [jobsRefresh, setJobsRefresh] = useState(0);
  const [playerJob, setPlayerJob] = useState<Job | null>(null);

  // Health poll — a slow/failing API on a free-tier host gets a friendly
  // "waking up" banner instead of silent errors.
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const start = Date.now();
      try {
        await api.health();
        if (!cancelled) setHealth(Date.now() - start > 4_000 ? "slow" : "ok");
      } catch {
        if (!cancelled) setHealth("down");
      }
    };
    void poll();
    const id = setInterval(poll, 15_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // Route normalization: unauthenticated hits on protected paths bounce to
  // /login; authenticated hits on /login bounce to the dashboard.
  useEffect(() => {
    if (session.kind === "anonymous" && PROTECTED_ROUTE.test(route) && route !== "/login") {
      navigate("/login");
    }
    if (session.kind === "authenticated" && route === "/login") {
      navigate("/dashboard");
    }
  }, [session.kind, route]);

  if (session.kind === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner label="Restoring session…" />
      </div>
    );
  }

  // ── Public surface ──────────────────────────────────────────────────
  // "/" is the marketing landing page; "/login" (and any protected path
  // while signed out) renders the auth form.
  if (session.kind === "anonymous") {
    if (route === "/login" || PROTECTED_ROUTE.test(route)) {
      return <AuthPage />;
    }
    return <LandingPage />;
  }

  // Signed-in users can still view the public landing page at "/".
  if (route === "/" || route === "") {
    return <LandingPage />;
  }

  const user = session.user;
  // "/login" while signed in renders as the dashboard while the redirect
  // effect above cleans the URL.
  const viewRoute = route === "/login" ? "/dashboard" : route;
  const isDashboard = viewRoute === "/dashboard";
  const isMedia = viewRoute.startsWith("/media");
  const jobMatch = /^\/jobs\/([0-9a-f-]{36})/.exec(viewRoute);

  const navLink = (active: boolean) =>
    `rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-ring ${
      active ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"
    }`;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-10 border-b border-border bg-card/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <a
            href="#/dashboard"
            className="flex items-center gap-2.5 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
            aria-label="StreamForge dashboard"
          >
            <span className="text-primary" aria-hidden="true">
              <ForgeIcon className="h-6 w-6" />
            </span>
            <span className="hidden text-lg font-bold tracking-tight text-foreground sm:inline">
              StreamForge
            </span>
          </a>

          <nav className="flex items-center gap-1" aria-label="Primary">
            <a href="#/dashboard" className={navLink(isDashboard)} aria-current={isDashboard ? "page" : undefined}>
              Dashboard
            </a>
            <a href="#/media" className={navLink(isMedia)} aria-current={isMedia ? "page" : undefined}>
              Media
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <ThemeToggle />
            <span className="hidden max-w-40 truncate text-sm text-muted-foreground md:inline" title={user.email}>
              {user.email}
            </span>
            <Button variant="ghost" className="px-2.5 py-1.5 text-xs" onClick={() => void logout()}>
              <LogoutIcon className="h-4 w-4" />
              <span className="hidden sm:inline">Sign out</span>
            </Button>
          </div>
        </div>
      </header>

      {config?.demoMode && (
        <div className="border-b border-info/40 bg-info/10">
          <div className="mx-auto max-w-6xl px-4 py-2 sm:px-6">
            <p className="text-xs font-medium text-foreground">
              Public demo — signed in as {user.email}. Uploads are temporary
              and may be cleaned up automatically.
            </p>
          </div>
        </div>
      )}

      {health !== "ok" && (
        <div className="border-b border-border bg-secondary/60">
          <div className="mx-auto max-w-6xl px-4 py-2 sm:px-6">
            <Alert tone="info">
              {health === "down"
                ? "Can't reach the API — it may be waking up. This usually takes a few seconds on a cold start; we'll keep retrying."
                : "The API is responding slowly — it may be waking up or under load."}
            </Alert>
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6">
        {isDashboard && (
          <div className="space-y-6">
            {config?.demoMode && <TryItGuide />}
            <section aria-labelledby="upload-heading">
              <h2 id="upload-heading" className="mb-3 text-xl font-bold tracking-tight text-foreground">
                Upload &amp; transcode
              </h2>
              <UploadZone onJobCreated={() => setJobsRefresh((k) => k + 1)} />
            </section>
            <section aria-labelledby="jobs-heading">
              <h2 id="jobs-heading" className="mb-3 text-xl font-bold tracking-tight text-foreground">
                Jobs
              </h2>
              <JobsPanel refreshKey={jobsRefresh} onPlay={setPlayerJob} />
            </section>
          </div>
        )}

        {isMedia && <MediaLibrary />}

        {jobMatch && (
          <JobDetail jobId={jobMatch[1]!} onChanged={() => setJobsRefresh((k) => k + 1)} />
        )}

        {!isDashboard && !isMedia && !jobMatch && (
          <EmptyState
            title="Page not found"
            body="That page doesn't exist."
            action={
              <Button variant="secondary" onClick={() => navigate("/dashboard")}>
                Back to dashboard
              </Button>
            }
          />
        )}
      </main>

      {playerJob && (
        <PlayerModal job={playerJob} onClose={() => setPlayerJob(null)} />
      )}

      <footer className="border-t border-border">
        <div className="mx-auto max-w-6xl px-4 py-4 text-xs text-muted-foreground sm:px-6">
          StreamForge · upload → probe → transcode → adaptive HLS
        </div>
      </footer>
    </div>
  );
}

/** Short "try it" guide shown on the dashboard in demo mode. */
function TryItGuide() {
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem("sf-hide-tryit") === "1",
  );
  if (dismissed) return null;
  const steps = [
    "Upload a short clip below (under the demo size/duration limits).",
    "Watch live progress on the job card — powered by SSE.",
    "Press Play to stream the adaptive HLS output and switch quality.",
  ];
  return (
    <Card className="border-info/40">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-foreground">Try it</h2>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            {steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
        <Button
          variant="ghost"
          className="px-2 py-1 text-xs"
          aria-label="Dismiss try-it guide"
          onClick={() => {
            setDismissed(true);
            try {
              localStorage.setItem("sf-hide-tryit", "1");
            } catch {
              /* storage unavailable */
            }
          }}
        >
          Dismiss
        </Button>
      </div>
    </Card>
  );
}

function PlayerModal({ job, onClose }: { job: Job; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`Player for job ${job.id.slice(0, 8)}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl">
        <div className="mb-2 flex items-center justify-between">
          <p className="truncate text-sm font-medium text-white">
            {job.inputKey.split("/").pop()}
          </p>
          <Button variant="secondary" className="px-3 py-1 text-xs" onClick={onClose}>
            Close
          </Button>
        </div>
        <Player jobId={job.id} />
      </div>
    </div>
  );
}

function JobDetail({
  jobId,
  onChanged,
}: {
  jobId: string;
  onChanged: () => void;
}) {
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setJob(await api.getJob(jobId));
      setError(null);
    } catch {
      setError("Could not load this job.");
    }
  }, [jobId]);

  useEffect(() => {
    void load();
  }, [load]);

  const live = job !== null && !TERMINAL_JOB_STATUSES.has(job.status) && job.status !== "cancelled";
  useEffect(() => {
    if (!live) return;
    return subscribeJobEvents(jobId, (e) => {
      setJob((j) =>
        j
          ? {
              ...j,
              status: (e.status as Job["status"]) ?? j.status,
              progress: e.progress ?? j.progress,
              error: e.message ?? j.error,
            }
          : j,
      );
    });
  }, [jobId, live]);

  const act = async (kind: "cancel" | "retry") => {
    setBusy(true);
    try {
      const updated = kind === "cancel" ? await api.cancelJob(jobId) : await api.retryJob(jobId);
      setJob(updated);
      onChanged();
    } catch {
      setError(`Could not ${kind} this job.`);
    } finally {
      setBusy(false);
    }
  };

  if (error && !job) {
    return <EmptyState title="Job unavailable" body={error} />;
  }
  if (!job) {
    return (
      <div className="flex justify-center py-16">
        <Spinner label="Loading job…" />
      </div>
    );
  }

  const pct = job.progress ?? 0;
  const playable = job.status === "completed";

  return (
    <div className="space-y-6">
      <div>
        <a href="#/dashboard" className="text-sm text-primary hover:underline">
          ← Back to dashboard
        </a>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-foreground">
            Job {job.id.slice(0, 8)}
          </h1>
          <Badge tone={jobBadgeTone(job.status)}>{job.status}</Badge>
        </div>
      </div>

      {playable && <Player jobId={job.id} />}

      <Card>
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">Input</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{job.inputKey}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Output prefix</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-foreground">
              {job.outputPrefix ?? "—"}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Progress</dt>
            <dd className="mt-0.5 tabular-nums text-foreground">{Math.round(pct)}%</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Created</dt>
            <dd className="mt-0.5 text-foreground">{new Date(job.createdAt).toLocaleString()}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Updated</dt>
            <dd className="mt-0.5 text-foreground">{new Date(job.updatedAt).toLocaleString()}</dd>
          </div>
          {job.error && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Error</dt>
              <dd className="mt-0.5 text-destructive">{job.error}</dd>
            </div>
          )}
        </dl>
        <div
          className="mt-4 h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={Math.round(pct)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`h-full rounded-full transition-all duration-300 ${playable ? "bg-success" : "bg-info"}`}
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {["queued", "probing", "transcoding", "packaging", "failed"].includes(job.status) && (
            <Button variant="ghost" className="px-3 py-1.5 text-xs text-destructive" disabled={busy} onClick={() => void act("cancel")}>
              Cancel job
            </Button>
          )}
          {["failed", "dead", "cancelled"].includes(job.status) && (
            <Button variant="secondary" className="px-3 py-1.5 text-xs" disabled={busy} onClick={() => void act("retry")}>
              <RefreshIcon /> Retry job
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
