import { useCallback, useRef, useState } from "react";
import type { Media } from "@streamforge/shared";
import { api, ApiError, uploadMedia } from "../api";
import { Alert, Card, UploadIcon } from "./ui";

type UploadState =
  | { kind: "idle" }
  | { kind: "dragging" }
  | { kind: "uploading"; fileName: string; loaded: number; total: number }
  | { kind: "enqueuing"; media: Media }
  | { kind: "done"; media: Media }
  | { kind: "error"; message: string };

interface Props {
  onJobCreated: () => void;
}

/**
 * Drag-and-drop video upload → multipart POST (XHR for progress) →
 * auto-enqueue a transcode job. Accepts video/* only; the API still
 * validates container/codecs via ffprobe.
 */
export function UploadZone({ onJobCreated }: Props) {
  const [state, setState] = useState<UploadState>({ kind: "idle" });
  const [queuedCount, setQueuedCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const startUpload = useCallback(
    async (file: File) => {
      if (!file.type.startsWith("video/") && !/\.(mp4|mov|mkv|webm|avi|ts|mts|m2ts)$/i.test(file.name)) {
        setState({
          kind: "error",
          message: "Please choose a video file (mp4, mov, mkv, webm, avi…).",
        });
        return;
      }
      const ac = new AbortController();
      abortRef.current = ac;
      setState({
        kind: "uploading",
        fileName: file.name,
        loaded: 0,
        total: file.size,
      });
      try {
        const media = await uploadMedia(
          file,
          ({ loaded, total }) =>
            setState((s) =>
              s.kind === "uploading" ? { ...s, loaded, total } : s,
            ),
          ac.signal,
        );
        setState({ kind: "enqueuing", media });
        await api.createJob(media.id);
        setQueuedCount((c) => c + 1);
        setState({ kind: "done", media });
        onJobCreated();
      } catch (err) {
        if (ac.signal.aborted) {
          setState({ kind: "idle" });
        } else {
          setState({
            kind: "error",
            message:
              err instanceof ApiError
                ? `${err.status ? `${err.status} ` : ""}${err.message}`
                : "Upload failed — check your connection and try again.",
          });
        }
      } finally {
        abortRef.current = null;
      }
    },
    [onJobCreated],
  );

  const busy = state.kind === "uploading" || state.kind === "enqueuing";
  const pct =
    state.kind === "uploading" && state.total > 0
      ? Math.round((state.loaded / state.total) * 100)
      : 0;

  return (
    <Card className="p-0">
      <input
        ref={inputRef}
        type="file"
        accept="video/*,.mkv,.ts,.mts,.m2ts"
        className="sr-only"
        aria-label="Choose a video file to upload"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void startUpload(f);
        }}
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setState({ kind: "dragging" });
        }}
        onDragLeave={() => setState({ kind: "idle" })}
        onDrop={(e) => {
          e.preventDefault();
          if (busy) return;
          const f = e.dataTransfer.files?.[0];
          if (f) void startUpload(f);
          else setState({ kind: "idle" });
        }}
        className={`flex w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-xl px-6 py-10 text-center transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait ${
          state.kind === "dragging"
            ? "border-2 border-dashed border-primary bg-secondary/50"
            : "border-2 border-dashed border-border bg-muted/40 hover:border-primary/60 hover:bg-secondary/30"
        }`}
        aria-label="Upload a video — click or drop a file"
      >
        <span className="text-primary" aria-hidden="true">
          <UploadIcon className="h-8 w-8" />
        </span>
        {state.kind === "uploading" ? (
          <>
            <p className="text-sm font-medium text-foreground">
              Uploading {state.fileName}…
            </p>
            <div
              className="h-2 w-full max-w-xs overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Upload progress"
            >
              <div
                className="h-full rounded-full bg-primary transition-all duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="text-xs tabular-nums text-muted-foreground">
              {pct}%
            </p>
            <span
              role="button"
              tabIndex={0}
              className="cursor-pointer text-xs font-medium text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              onClick={(e) => {
                e.stopPropagation();
                abortRef.current?.abort();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.stopPropagation();
                  abortRef.current?.abort();
                }
              }}
            >
              Cancel upload
            </span>
          </>
        ) : state.kind === "enqueuing" ? (
          <p className="text-sm font-medium text-foreground">
            Validating &amp; queueing {state.media.filename}…
          </p>
        ) : (
          <>
            <p className="text-sm font-medium text-foreground">
              Drop a video here, or click to browse
            </p>
            <p className="text-xs text-muted-foreground">
              MP4, MOV, MKV, WebM, AVI — probed and transcoded to adaptive HLS
            </p>
          </>
        )}
      </button>

      {state.kind === "done" && (
        <div className="border-t border-border px-5 py-3">
          <Alert tone="success">
            <span className="font-medium">{state.media.filename}</span> uploaded
            {state.media.checksum ? " (deduplicated)" : ""} — transcode job queued.
          </Alert>
        </div>
      )}
      {state.kind === "error" && (
        <div className="border-t border-border px-5 py-3">
          <Alert tone="error">{state.message}</Alert>
        </div>
      )}
      {queuedCount > 0 && state.kind === "idle" && (
        <p className="px-5 pb-3 text-xs text-muted-foreground">
          {queuedCount} upload{queuedCount === 1 ? "" : "s"} this session —
          watch progress on the job cards below.
        </p>
      )}
    </Card>
  );
}
