import { pino } from "pino";
import type { FastifyBaseLogger } from "fastify";
import type { Env } from "../config/env.js";

export type Logger = FastifyBaseLogger;

export function createLogger(env: Env): Logger {
  return pino({
    level: env.LOG_LEVEL,
    base: { service: "streamforge-api" },
    timestamp: pino.stdTimeFunctions.isoTime,
  }) as unknown as Logger;
}
