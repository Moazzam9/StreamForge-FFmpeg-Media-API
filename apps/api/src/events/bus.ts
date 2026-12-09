import pg from "pg";
import type { Env } from "../config/env.js";
import { JOB_EVENTS_CHANNEL } from "../db/job-events.js";

export interface JobEventPayload {
  eventId: number;
  jobId: string;
  kind: "progress" | "status" | "error";
  status: string | null;
  progress: number | null;
  message: string | null;
}

type EventListener = (e: JobEventPayload) => void;
type ResyncListener = () => void;

const MAX_BACKOFF_MS = 30_000;

/**
 * Process-wide fan-out for job events.
 *
 * One dedicated DIRECT Postgres connection runs `LISTEN sf_job_events`;
 * workers `pg_notify` the same channel. Postgres delivers each notification
 * to every listening session, so every API instance sees every event —
 * the API stays stateless (no shared memory, no sticky sessions).
 *
 * The connection auto-reconnects with backoff. After a reconnect, `resync`
 * listeners fire so SSE connections can replay events missed during the gap
 * (the durable job_events table is the source of truth).
 */
export class JobEventBus {
  private client: pg.Client | null = null;
  private listeners = new Map<string, Set<EventListener>>();
  private resyncListeners = new Set<ResyncListener>();
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private everConnected = false;
  private readyResolve!: () => void;
  /** Resolves once the LISTEN connection is established (or first attempt fails). */
  readonly ready: Promise<void>;

  constructor(private readonly env: Env) {
    this.ready = new Promise((resolve) => {
      this.readyResolve = resolve;
    });
  }

  start(): void {
    void this.connect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, MAX_BACKOFF_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const client = new pg.Client({
      connectionString: this.env.DATABASE_URL_DIRECT,
    });

    const onDown = () => {
      if (this.client === client) this.client = null;
      void client.end().catch(() => {});
      if (this.stopped) return;
      // Events may have been missed while disconnected — let subscribers
      // replay from the durable table.
      if (this.everConnected) {
        for (const fn of this.resyncListeners) {
          try {
            fn();
          } catch {
            /* listener errors must not kill the bus */
          }
        }
      }
      this.scheduleReconnect();
    };
    client.on("error", onDown);
    client.on("end", onDown);
    client.on("notification", (msg) => {
      if (msg.channel !== JOB_EVENTS_CHANNEL || !msg.payload) return;
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(msg.payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const e: JobEventPayload = {
        eventId: Number(raw.id),
        jobId: String(raw.job_id),
        kind: raw.kind as JobEventPayload["kind"],
        status: (raw.status as string | null) ?? null,
        progress: raw.progress == null ? null : Number(raw.progress),
        message: (raw.message as string | null) ?? null,
      };
      if (!e.jobId || !Number.isFinite(e.eventId)) return;
      for (const fn of this.listeners.get(e.jobId) ?? []) {
        try {
          fn(e);
        } catch {
          /* listener errors must not kill the bus */
        }
      }
    });

    try {
      await client.connect();
      await client.query(`LISTEN ${JOB_EVENTS_CHANNEL}`);
    } catch {
      await client.end().catch(() => {});
      this.readyResolve(); // don't block SSE on a down DB — replay still works
      this.scheduleReconnect();
      return;
    }

    this.client = client;
    this.reconnectAttempt = 0;
    if (this.everConnected) {
      for (const fn of this.resyncListeners) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    }
    this.everConnected = true;
    this.readyResolve();
  }

  /** Subscribe to live events for one job. Returns an unsubscribe fn. */
  subscribe(jobId: string, fn: EventListener): () => void {
    let set = this.listeners.get(jobId);
    if (!set) {
      set = new Set();
      this.listeners.set(jobId, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(jobId);
    };
  }

  /** Called after every (re)connect — subscribers replay missed events. */
  onResync(fn: ResyncListener): () => void {
    this.resyncListeners.add(fn);
    return () => this.resyncListeners.delete(fn);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const client = this.client;
    this.client = null;
    if (client) await client.end().catch(() => {});
  }
}
