import type {
  AuthResponse,
  HealthResponse,
  Job,
  Media,
  User,
} from "@streamforge/shared";

/** RFC 7807 problem details surfaced as a typed error. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
    public readonly title?: string,
  ) {
    super(detail || title || `HTTP ${status}`);
    this.name = "ApiError";
  }
}

async function parseProblem(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as {
      title?: string;
      detail?: string;
      status?: number;
    };
    return new ApiError(res.status, body.detail ?? "", body.title);
  } catch {
    return new ApiError(res.status, res.statusText);
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : null,
    credentials: "same-origin",
  });
  if (!res.ok) throw await parseProblem(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const get = <T>(path: string) => request<T>("GET", path);
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body);
const del = <T>(path: string) => request<T>("DELETE", path);

// ── Auth ──────────────────────────────────────────────────────────────
// The browser authenticates via the httpOnly `sf_access` cookie (set by
// login/register/refresh), so no token handling is needed here.

export interface PublicConfig {
  demoMode: boolean;
  demoEmail?: string;
}

export const api = {
  health: () => get<HealthResponse>("/health"),
  config: () => get<PublicConfig>("/api/config"),

  register: (email: string, password: string) =>
    post<AuthResponse>("/api/auth/register", { email, password }),
  login: (email: string, password: string) =>
    post<AuthResponse>("/api/auth/login", { email, password }),
  logout: () => post<void>("/api/auth/logout"),
  /** One-click demo sign-in — only exists when the API runs DEMO_MODE. */
  demoLogin: () => post<AuthResponse>("/api/auth/demo-login"),
  /** Rotates the refresh cookie and returns the current user. */
  refresh: () => post<AuthResponse>("/api/auth/refresh"),
  me: () => get<User>("/api/auth/me"),

  // ── Media ──────────────────────────────────────────────────────────
  listMedia: async (page: number, pageSize = 12) => {
    const offset = (page - 1) * pageSize;
    const res = await fetch(`/api/media?limit=${pageSize}&offset=${offset}`, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw await parseProblem(res);
    const items = (await res.json()) as Media[];
    const total = Number(res.headers.get("x-total-count") ?? items.length);
    return { items, total };
  },
  deleteMedia: (id: string) => del<void>(`/api/media/${id}`),

  // ── Jobs ───────────────────────────────────────────────────────────
  listJobs: (limit = 50) => get<Job[]>(`/api/jobs?limit=${limit}`),
  getJob: (id: string) => get<Job>(`/api/jobs/${id}`),
  createJob: (mediaId: string) =>
    post<Job>("/api/jobs", { mediaId } satisfies { mediaId: string }),
  cancelJob: (id: string) => post<Job>(`/api/jobs/${id}/cancel`),
  retryJob: (id: string) => post<Job>(`/api/jobs/${id}/retry`),

  /** Authenticated HLS URL for a completed job (cookie auth via hls.js). */
  hlsUrl: (jobId: string, path = "master.m3u8") =>
    `/api/jobs/${jobId}/hls/${path}`,
};

export interface UploadProgress {
  loaded: number;
  total: number;
}

/**
 * Multipart upload with real upload-progress events (fetch cannot report
 * request-body progress, so this uses XMLHttpRequest).
 */
export function uploadMedia(
  file: File,
  onProgress?: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<Media> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/media/upload");
    xhr.withCredentials = true;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress({ loaded: e.loaded, total: e.total });
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as Media);
        } catch {
          reject(new ApiError(xhr.status, "invalid upload response"));
        }
      } else {
        try {
          const body = JSON.parse(xhr.responseText) as {
            detail?: string;
            title?: string;
          };
          reject(new ApiError(xhr.status, body.detail ?? "", body.title));
        } catch {
          reject(new ApiError(xhr.status, xhr.statusText));
        }
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "network error during upload"));
    xhr.onabort = () => reject(new ApiError(0, "upload aborted"));

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const fd = new FormData();
    fd.append("file", file, file.name);
    xhr.send(fd);
  });
}

// ── SSE ───────────────────────────────────────────────────────────────

export interface JobEventMessage {
  jobId: string;
  kind: "progress" | "status" | "error";
  status: string | null;
  progress: number | null;
  message: string | null;
}

export const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "dead",
  "cancelled",
]);

/**
 * Subscribe to live job events. Cookies authenticate automatically
 * (same-origin). The browser handles Last-Event-ID resume on reconnect;
 * we close the stream ourselves once a terminal status arrives (the
 * server also closes, but EventSource would otherwise reconnect-loop).
 */
export function subscribeJobEvents(
  jobId: string,
  onEvent: (e: JobEventMessage) => void,
): () => void {
  const es = new EventSource(`/api/v1/jobs/${jobId}/events`);
  const handler = (ev: MessageEvent) => {
    try {
      const data = JSON.parse(ev.data as string) as JobEventMessage;
      onEvent(data);
      if (data.status && TERMINAL_JOB_STATUSES.has(data.status)) {
        es.close();
      }
    } catch {
      // malformed frame — ignore
    }
  };
  es.addEventListener("progress", handler);
  es.addEventListener("status", handler);
  es.addEventListener("error", handler);
  return () => es.close();
}
