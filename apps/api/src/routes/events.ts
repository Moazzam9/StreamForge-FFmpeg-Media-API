import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getJob } from "../db/jobs.js";
import type { JobEventPayload } from "../events/bus.js";
import { HttpError } from "../plugins/errors.js";

const JobIdParamsSchema = z.object({ id: z.string().uuid() });

const TERMINAL_STATUSES = new Set(["completed", "dead", "cancelled"]);
const HEARTBEAT_MS = 15_000;
const REPLAY_LIMIT = 2000;

interface EventRow {
  id: string;
  kind: string;
  status: string | null;
  progress: number | null;
  message: string | null;
}

function rowToPayload(jobId: string, r: EventRow): JobEventPayload {
  return {
    eventId: Number(r.id),
    jobId,
    kind: r.kind as JobEventPayload["kind"],
    status: r.status,
    progress: r.progress,
    message: r.message,
  };
}

/**
 * GET /api/v1/jobs/:id/events — Server-Sent Events stream of job progress.
 *
 * Auth: Bearer JWT or the httpOnly `sf_access` cookie (EventSource cannot
 * set headers). Ownership is enforced before the stream opens — a foreign
 * job id gets a plain 404, never a stream.
 *
 * Resume: clients send `Last-Event-ID`; we replay job_events rows with
 * id > that value (the durable table is the source of truth, so resume
 * works across API instances and reconnects). A fresh connection gets a
 * snapshot of the current job state first.
 */
async function streamJobEvents(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const { id } = JobIdParamsSchema.parse(request.params);
  const job = await getJob(app.db, request.user!.id, id);
  if (!job) {
    throw new HttpError(404, "Not Found", `job not found: ${id}`);
  }

  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // disable proxy buffering (nginx etc.)
  });

  let closed = false;
  let live = false;
  let lastWrittenId = 0;
  const pending: JobEventPayload[] = [];

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    offResync();
    raw.end();
  };

  const writePayload = (e: JobEventPayload): void => {
    if (closed || e.eventId <= lastWrittenId) return;
    lastWrittenId = e.eventId;
    const data = JSON.stringify({
      jobId: e.jobId,
      kind: e.kind,
      status: e.status,
      progress: e.progress,
      message: e.message,
    });
    raw.write(`id: ${e.eventId}\nevent: ${e.kind}\ndata: ${data}\n\n`);
    // 'failed' is retry-pending (not terminal); dead/cancelled/completed close.
    if (e.kind !== "progress" && e.status && TERMINAL_STATUSES.has(e.status)) {
      close();
    }
  };

  const fetchMissed = async (afterId: number): Promise<JobEventPayload[]> => {
    const { rows } = await app.db.query<EventRow>(
      `SELECT id, kind, status, progress, message
       FROM job_events
       WHERE job_id = $1 AND id > $2
       ORDER BY id
       LIMIT ${REPLAY_LIMIT}`,
      [id, afterId],
    );
    return rows.map((r) => rowToPayload(id, r));
  };

  // Subscribe BEFORE replaying so events landing mid-replay are buffered
  // in `pending` and flushed afterwards — no gap, no duplicates (dedupe
  // by eventId in writePayload).
  const unsubscribe = app.eventBus.subscribe(id, (e) => {
    if (live) writePayload(e);
    else pending.push(e);
  });
  const offResync = app.eventBus.onResync(() => {
    // LISTEN connection dropped and recovered — replay anything missed.
    void (async () => {
      if (closed) return;
      const missed = await fetchMissed(lastWrittenId).catch(() => []);
      for (const e of missed) writePayload(e);
    })();
  });

  const heartbeat = setInterval(() => {
    if (!closed) raw.write(": heartbeat\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  raw.on("close", close);

  try {
    // Wait (bounded) for LISTEN to be active so the subscribe→replay
    // sequence cannot miss a notification.
    await Promise.race([
      app.eventBus.ready,
      new Promise((r) => setTimeout(r, 10_000)),
    ]);

    const lastEventId = Number(request.headers["last-event-id"] ?? 0) || 0;

    if (lastEventId > 0) {
      // Resume: replay durable events after the client's last seen id.
      for (const e of await fetchMissed(lastEventId)) writePayload(e);
      if (pending.length === 0 && TERMINAL_STATUSES.has(job.status)) {
        // Client's cursor is already at/past the end — close cleanly.
        close();
        return;
      }
    } else {
      // Fresh connect: snapshot current state at the current max event id.
      const { rows: maxRows } = await app.db.query<{ max_id: string | null }>(
        "SELECT MAX(id)::text AS max_id FROM job_events WHERE job_id = $1",
        [id],
      );
      const snapId = Number(maxRows[0]?.max_id ?? 0);
      // Step the cursor back one so the snapshot itself passes the
      // eventId <= lastWrittenId dedupe even when snapId is 0 (a job with
      // no events yet — e.g. freshly queued).
      lastWrittenId = snapId - 1;
      writePayload({
        eventId: snapId,
        jobId: id,
        kind: "status",
        status: job.status,
        progress: job.progress,
        message: job.error,
      });
    }

    // Flush anything that arrived while replaying (id-ordered, deduped).
    pending.sort((a, b) => a.eventId - b.eventId);
    for (const e of pending.splice(0)) writePayload(e);
    live = true;

    // Job may have reached a terminal state between the ownership read and
    // now — the terminal event (live or replayed) closes the stream; if it
    // predates our cursor, close explicitly.
    if (!closed && TERMINAL_STATUSES.has(job.status)) {
      const { rows: tail } = await app.db.query<{ status: string }>(
        "SELECT status FROM jobs WHERE id = $1",
        [id],
      );
      if (tail[0] && TERMINAL_STATUSES.has(tail[0].status)) close();
    }
  } catch (err) {
    if (!closed) {
      raw.write(
        `event: error\ndata: ${JSON.stringify({ message: String(err) })}\n\n`,
      );
      close();
    }
  }
}

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  const opts = {
    preHandler: [app.authenticate],
    schema: {
      tags: ["jobs"],
      summary: "Stream job progress events (Server-Sent Events)",
      security: [{ bearerAuth: [] }],
      produces: ["text/event-stream"],
    },
  };

  // Spec path + convenience alias on the unversioned API. Params are
  // validated inside streamJobEvents (zod) so both registrations share it.
  app.get("/api/v1/jobs/:id/events", opts, (req, rep) =>
    streamJobEvents(app, req, rep),
  );
  app.get("/api/jobs/:id/events", opts, (req, rep) =>
    streamJobEvents(app, req, rep),
  );
}
