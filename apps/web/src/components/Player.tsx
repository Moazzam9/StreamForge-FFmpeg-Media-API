import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { api } from "../api";
import { Alert, Card, Spinner } from "./ui";

interface Level {
  index: number;
  label: string;
}

/**
 * hls.js player with quality switching. The video surface is always dark
 * (`.video-surface`) per the design system — light app chrome must not
 * distort playback. Falls back to native HLS where available (Safari).
 */
export function Player({ jobId }: { jobId: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ready"; levels: Level[] }
    | { kind: "error"; message: string }
  >({ kind: "loading" });
  const [quality, setQuality] = useState("auto");

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    setState({ kind: "loading" });

    const src = api.hlsUrl(jobId);

    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true });
      hlsRef.current = hls;
      hls.loadSource(src);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (cancelled) return;
        const levels: Level[] = hls.levels.map((l, i) => ({
          index: i,
          label: l.height ? `${l.height}p` : `Level ${i + 1}`,
        }));
        setState({ kind: "ready", levels });
      });

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (cancelled) return;
        if (data.fatal) {
          setState({
            kind: "error",
            message:
              data.type === Hls.ErrorTypes.NETWORK_ERROR
                ? "Network error loading the stream."
                : "Playback error — the stream may still be processing.",
          });
        }
      });

      return () => {
        cancelled = true;
        hls.destroy();
        hlsRef.current = null;
      };
    }

    // Native HLS (Safari): no quality API exposed — hide the selector.
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
      video.addEventListener("loadedmetadata", () => {
        if (!cancelled) setState({ kind: "ready", levels: [] });
      });
      return () => {
        cancelled = true;
        video.removeAttribute("src");
        video.load();
      };
    }

    setState({ kind: "error", message: "HLS playback is not supported in this browser." });
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  const onQualityChange = (value: string) => {
    setQuality(value);
    const hls = hlsRef.current;
    if (!hls) return;
    hls.currentLevel = value === "auto" ? -1 : Number(value);
  };

  return (
    <Card className="overflow-hidden p-0">
      <div className="video-surface relative aspect-video w-full">
        <video
          ref={videoRef}
          className="h-full w-full"
          controls
          playsInline
          preload="metadata"
          aria-label="Video player"
        />
        {state.kind === "loading" && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Spinner label="Loading stream…" />
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3">
        {state.kind === "ready" && state.levels.length > 0 ? (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            Quality
            <select
              value={quality}
              onChange={(e) => onQualityChange(e.target.value)}
              className="cursor-pointer rounded-lg border border-border bg-card px-2 py-1 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              aria-label="Playback quality"
            >
              <option value="auto">Auto</option>
              {state.levels.map((l) => (
                <option key={l.index} value={String(l.index)}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        ) : state.kind === "ready" ? (
          <span className="text-xs text-muted-foreground">
            {state.levels[0]?.label ?? "Single rendition"} · adaptive HLS
          </span>
        ) : (
          <span />
        )}
      </div>

      {state.kind === "error" && (
        <div className="border-t border-border px-4 py-3">
          <Alert tone="error">{state.message}</Alert>
        </div>
      )}
    </Card>
  );
}
