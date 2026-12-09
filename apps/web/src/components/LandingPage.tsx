import { useState } from "react";
import { useAuth } from "../auth";
import { navigate } from "../router";
import { ApiError } from "../api";
import { ThemeToggle } from "./ThemeToggle";
import {
  Alert,
  Button,
  Card,
  ClapperboardIcon,
  ForgeIcon,
  GithubIcon,
  RadioIcon,
  ShieldIcon,
} from "./ui";

const FEATURES = [
  {
    icon: ClapperboardIcon,
    title: "FFmpeg Transcoding",
    body: "Adaptive HLS laddering with ultrafast encoding, optimized for low-CPU environments.",
  },
  {
    icon: RadioIcon,
    title: "Real-time SSE",
    body: "Watch progress stream live to the browser instantly via Server-Sent Events.",
  },
  {
    icon: ShieldIcon,
    title: "Secure Storage",
    body: "S3-compatible object storage with authenticated, expiring delivery for safe playback.",
  },
] as const;

const GITHUB_URL = "https://github.com/Moazzam9/StreamForge-FFmpeg-Media-API";

export function LandingPage() {
  const { demoLogin, config } = useAuth();
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);

  const tryDemo = async () => {
    setDemoError(null);
    setDemoBusy(true);
    try {
      await demoLogin();
      navigate("/dashboard");
    } catch (err) {
      setDemoError(
        err instanceof ApiError
          ? "Demo sign-in is unavailable right now."
          : "Demo sign-in failed — please try again.",
      );
      setDemoBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      {/* ── Navbar ─────────────────────────────────────────────────── */}
      <header className="sticky top-0 z-10 border-b border-border/60 bg-background/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <a
            href="#/"
            className="flex items-center gap-2.5 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
            aria-label="StreamForge home"
          >
            <span className="text-primary" aria-hidden="true">
              <ForgeIcon className="h-7 w-7" />
            </span>
            <span className="text-lg font-bold tracking-tight">StreamForge</span>
          </a>
          <div className="flex items-center gap-2">
            <ThemeToggle />
            <Button
              variant="secondary"
              className="px-4 py-2 text-sm"
              onClick={() => navigate("/login")}
            >
              Sign In
            </Button>
          </div>
        </div>
      </header>

      {/* ── Hero ───────────────────────────────────────────────────── */}
      <section className="relative overflow-hidden">
        <div className="landing-grid absolute inset-0" aria-hidden="true" />
        <div
          className="absolute -top-40 left-1/2 h-96 w-[42rem] -translate-x-1/2 rounded-full bg-primary/15 blur-3xl"
          aria-hidden="true"
        />
        <div className="relative mx-auto max-w-6xl px-4 pb-20 pt-20 sm:px-6 sm:pb-28 sm:pt-28">
          <div className="mx-auto max-w-3xl text-center">
            <p className="mb-4 inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
              Media processing infrastructure
            </p>
            <h1 className="text-4xl font-bold leading-[1.05] tracking-tight sm:text-6xl">
              Enterprise-Grade Video Processing.{" "}
              <span className="text-primary">Built for Scale.</span>
            </h1>
            <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
              Upload video, watch it transcode to adaptive HLS via FFmpeg in
              real time, and stream it securely — powered by Node.js,
              PostgreSQL, and S3-compatible object storage.
            </p>
            <div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Button
                className="w-full px-6 py-3 text-base sm:w-auto"
                onClick={() => navigate("/login")}
              >
                Get Started
              </Button>
              {config?.demoMode && (
                <Button
                  variant="secondary"
                  className="w-full border-primary px-6 py-3 text-base text-primary sm:w-auto"
                  disabled={demoBusy}
                  onClick={() => void tryDemo()}
                >
                  {demoBusy ? "Entering demo…" : "Explore the Live Demo"}
                </Button>
              )}
            </div>
            {demoError && (
              <div className="mx-auto mt-4 max-w-md">
                <Alert tone="error">{demoError}</Alert>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ── Features ───────────────────────────────────────────────── */}
      <section className="mx-auto w-full max-w-6xl flex-1 px-4 pb-20 sm:px-6">
        <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
          {FEATURES.map((f) => (
            <Card
              key={f.title}
              className="transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-[var(--shadow-lg)]"
            >
              <span
                className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-lg bg-primary/10 text-primary"
                aria-hidden="true"
              >
                <f.icon className="h-6 w-6" />
              </span>
              <h2 className="text-lg font-bold tracking-tight">{f.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {f.body}
              </p>
            </Card>
          ))}
        </div>
      </section>

      {/* ── Footer ─────────────────────────────────────────────────── */}
      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 py-6 text-sm text-muted-foreground sm:flex-row sm:px-6">
          <p>© 2026 StreamForge.</p>
          <div className="flex items-center gap-4">
            <span>Built with Node.js, React, and FFmpeg</span>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              aria-label="StreamForge on GitHub"
              className="rounded-lg p-1 text-muted-foreground transition-colors duration-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <GithubIcon className="h-5 w-5" />
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
