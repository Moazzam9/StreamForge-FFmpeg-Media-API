import { spawn, type ChildProcess } from "node:child_process";

export class TranscodeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`ffmpeg exceeded timeout of ${timeoutMs}ms`);
    this.name = "TranscodeTimeoutError";
  }
}

export class TranscodeCancelledError extends Error {
  constructor() {
    super("transcode cancelled");
    this.name = "TranscodeCancelledError";
  }
}

export interface RunFfmpegOptions {
  ffmpegPath: string;
  args: string[];
  /** Working directory for the child (defaults to process cwd). */
  cwd?: string;
  /** Hard wall-clock limit; the process is killed when exceeded. */
  timeoutMs: number;
  /** External cancellation (e.g. job cancelled / server shutdown). */
  signal?: AbortSignal;
  /** Called with each stdout chunk (progress data when -progress pipe:1). */
  onStdout?: (chunk: string) => void;
  /** Called with each stderr chunk (diagnostics; bounded by caller if needed). */
  onStderr?: (chunk: string) => void;
  /** Exposes the spawned child (used by tests to verify kill). */
  onSpawn?: (child: ChildProcess) => void;
}

export interface RunFfmpegResult {
  exitCode: number;
  /** Tail of stderr for error reporting. */
  stderrTail: string;
}

const STDERR_TAIL_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5_000;

/**
 * Spawn ffmpeg with argument arrays only (never a shell string).
 * - timeoutMs → SIGTERM, then SIGKILL after a grace period
 * - signal abort → same kill path, rejects with TranscodeCancelledError
 * - stderr is captured (bounded tail) for diagnostics
 * - resolves only after the child has exited and streams are drained
 */
export function runFfmpeg(opts: RunFfmpegOptions): Promise<RunFfmpegResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.ffmpegPath, opts.args, {
      cwd: opts.cwd,
      // No shell → no injection; stdio pipes only.
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    opts.onSpawn?.(child);

    let stderrTail = "";
    let stdoutBuf = "";
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const kill = () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      // Escalate to SIGKILL if it does not exit promptly.
      setTimeout(() => {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      }, KILL_GRACE_MS).unref();
    };

    const onAbort = () => {
      cancelled = true;
      kill();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    timer.unref();

    if (opts.signal) {
      if (opts.signal.aborted) {
        cancelled = true;
        kill();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      // Flush complete lines; keep any partial tail for the next chunk.
      let nl: number;
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        opts.onStdout?.(line + "\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      stderrChunks.push(chunk);
      // Keep only the tail — ffmpeg can be chatty on corrupt input.
      while (stderrBytes > STDERR_TAIL_BYTES && stderrChunks.length > 1) {
        const first = stderrChunks[0]!;
        stderrBytes -= first.length;
        stderrChunks.shift();
      }
      opts.onStderr?.(chunk.toString("utf8"));
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (stdoutBuf.length > 0) opts.onStdout?.(stdoutBuf);
      if (settled) return;
      settled = true;
      cleanup();
      stderrTail = Buffer.concat(stderrChunks).toString("utf8");

      if (timedOut) {
        reject(new TranscodeTimeoutError(opts.timeoutMs));
      } else if (cancelled || opts.signal?.aborted) {
        reject(new TranscodeCancelledError());
      } else if (code !== 0) {
        reject(
          new Error(
            `ffmpeg exited with code ${code}: ${stderrTail.slice(-2000)}`,
          ),
        );
      } else {
        resolve({ exitCode: code ?? 0, stderrTail });
      }
    });
  });
}

/** True if `err` is one of our supervision errors. */
export function isSupervisionError(err: unknown): boolean {
  return (
    err instanceof TranscodeTimeoutError || err instanceof TranscodeCancelledError
  );
}
