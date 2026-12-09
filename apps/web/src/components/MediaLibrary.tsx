import { useCallback, useEffect, useState } from "react";
import type { Media } from "@streamforge/shared";
import { api, ApiError } from "../api";
import {
  Alert,
  Button,
  Card,
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  FilmIcon,
  formatBytes,
  formatDate,
  formatDuration,
  Spinner,
  TrashIcon,
} from "./ui";

const PAGE_SIZE = 12;

/** Paginated media library backed by GET /api/media?limit&offset. */
export function MediaLibrary() {
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<Media[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async (p: number) => {
    setError(null);
    try {
      const res = await api.listMedia(p, PAGE_SIZE);
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load media.");
      setItems([]);
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [page, load]);

  const remove = async (m: Media) => {
    setDeleting(m.id);
    try {
      await api.deleteMedia(m.id);
      await load(page);
    } catch {
      setError("Could not delete this media record.");
    } finally {
      setDeleting(null);
    }
  };

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <section aria-labelledby="media-heading" className="space-y-4">
      <div className="flex items-end justify-between">
        <div>
          <h2 id="media-heading" className="text-2xl font-bold tracking-tight text-foreground">
            Media library
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {total} uploaded {total === 1 ? "file" : "files"}
          </p>
        </div>
      </div>

      {error && <Alert tone="error">{error}</Alert>}

      {items === null && !error ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading media…" />
        </div>
      ) : items !== null && items.length === 0 ? (
        <EmptyState
          icon={<FilmIcon />}
          title="No media yet"
          body="Uploaded videos appear here with their probe metadata."
        />
      ) : (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {items!.map((m) => (
            <li key={m.id}>
              <Card className="flex h-full flex-col gap-2">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-primary" aria-hidden="true">
                    <FilmIcon className="h-8 w-8" />
                  </span>
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-xs text-muted-foreground hover:text-destructive"
                    disabled={deleting === m.id}
                    onClick={() => void remove(m)}
                    aria-label={`Delete ${m.filename}`}
                  >
                    <TrashIcon />
                  </Button>
                </div>
                <p className="truncate text-sm font-semibold text-foreground" title={m.filename}>
                  {m.filename}
                </p>
                <dl className="mt-auto space-y-0.5 text-xs text-muted-foreground">
                  <div className="flex justify-between gap-2">
                    <dt>Size</dt>
                    <dd className="tabular-nums">{formatBytes(m.sizeBytes)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>Duration</dt>
                    <dd className="tabular-nums">{formatDuration(m.durationMs)}</dd>
                  </div>
                  {(m.width !== null || m.videoCodec) && (
                    <div className="flex justify-between gap-2">
                      <dt>Video</dt>
                      <dd>
                        {m.width !== null && m.height !== null
                          ? `${m.width}×${m.height}`
                          : ""}
                        {m.videoCodec ? ` ${m.videoCodec}` : ""}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-2">
                    <dt>Uploaded</dt>
                    <dd>{formatDate(m.createdAt)}</dd>
                  </div>
                </dl>
              </Card>
            </li>
          ))}
        </ul>
      )}

      {pages > 1 && (
        <nav aria-label="Media library pagination" className="flex items-center justify-center gap-3">
          <Button
            variant="secondary"
            className="px-3 py-1.5 text-xs"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            aria-label="Previous page"
          >
            <ChevronLeftIcon /> Prev
          </Button>
          <span className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
            Page {page} of {pages}
          </span>
          <Button
            variant="secondary"
            className="px-3 py-1.5 text-xs"
            disabled={page >= pages}
            onClick={() => setPage((p) => p + 1)}
            aria-label="Next page"
          >
            Next <ChevronRightIcon />
          </Button>
        </nav>
      )}
    </section>
  );
}
