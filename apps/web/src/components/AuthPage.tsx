import { useState, type FormEvent } from "react";
import { useAuth } from "../auth";
import { ApiError } from "../api";
import { Alert, Button, Field, ForgeIcon, Input } from "./ui";

export function AuthPage() {
  const { login, register, demoLogin, config } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "login") await login(email, password);
      else await register(email, password);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? "An account with this email already exists — try signing in."
          : err instanceof ApiError && err.status === 401
            ? "Invalid email or password."
            : "Something went wrong — check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3 text-center">
          <span className="text-primary" aria-hidden="true">
            <ForgeIcon className="h-10 w-10" />
          </span>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              StreamForge
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Sign in to your media processing workspace
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => void submit(e)}
          className="space-y-4 rounded-xl border border-border bg-card p-6 shadow-[var(--shadow-md)]"
        >
          <div className="grid grid-cols-2 gap-2 rounded-lg bg-muted p-1">
            {(["login", "register"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setMode(m);
                  setError(null);
                }}
                aria-pressed={mode === m}
                className={`cursor-pointer rounded-md px-3 py-1.5 text-sm font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-ring ${
                  mode === m
                    ? "bg-card text-foreground shadow-[var(--shadow-sm)]"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {m === "login" ? "Sign in" : "Create account"}
              </button>
            ))}
          </div>

          <Field label="Email" htmlFor="auth-email">
            <Input
              id="auth-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </Field>
          <Field
            label="Password"
            htmlFor="auth-password"
            hint={mode === "register" ? "At least 8 characters." : undefined}
          >
            <Input
              id="auth-password"
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              required
              minLength={mode === "register" ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </Field>

          {error && <Alert tone="error">{error}</Alert>}

          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}
          </Button>
        </form>

        {config?.demoMode && (
          <div className="mt-4 rounded-xl border border-info/40 bg-info/10 p-4">
            <p className="text-sm font-semibold text-foreground">Public demo</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Explore StreamForge without signing up — uploads are temporary
              and a few short sample videos are ready to play.
            </p>
            <Button
              variant="secondary"
              className="mt-3 w-full"
              disabled={demoBusy || busy}
              onClick={() => {
                setError(null);
                setDemoBusy(true);
                demoLogin()
                  .catch(() =>
                    setError("Demo sign-in failed — the demo account may not be seeded yet."),
                  )
                  .finally(() => setDemoBusy(false));
              }}
            >
              {demoBusy ? "Signing in…" : "Sign in as demo user"}
            </Button>
          </div>
        )}

        <p className="mt-6 text-center">
          <a
            href="#/"
            className="text-sm text-muted-foreground transition-colors duration-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            ← Back to home
          </a>
        </p>
      </div>
    </div>
  );
}
