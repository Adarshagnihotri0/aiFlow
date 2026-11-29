/**
 * Execution traces: one row per proxied model request in `execution_traces` (migrations/).
 *
 *   routing_ms   arrival → the route handler starting
 *   adapter_ms   handler start → response finished: the provider call, whole stream included
 *   total_ms     wall-clock time until the response finished or the client went away
 *
 * Traces hold timings and status only, never prompt or response text. Saving is fire-and-forget:
 * a database problem is logged and never affects the request.
 */

import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { logger } from './utils/logger';

export type TraceRoute = 'anthropic' | 'openai' | 'legacy' | 'responses';
export type TraceStatus = 'success' | 'error' | 'aborted';

export interface ExecutionTraceRow {
  trace_id: string;
  route: TraceRoute;
  routing_ms: number | null;
  prompt_build_ms: number | null;
  adapter_ms: number | null;
  total_ms: number;
  status: TraceStatus;
  error_message: string | null;
  project_root: string | null;
}

/** Where finished traces go. */
export type TraceSink = (row: ExecutionTraceRow) => void;

export class Trace {
  readonly id = randomUUID();
  private readonly startedAt = performance.now();
  private routedAt: number | null = null;
  private error: string | null = null;

  constructor(readonly route: TraceRoute) {}

  /** Mark the moment the route handler starts. */
  routed(): void {
    this.routedAt ??= performance.now();
  }

  fail(message: string): void {
    this.error ??= message.slice(0, 500);
  }

  toRow(statusCode: number, finished: boolean): ExecutionTraceRow {
    const now = performance.now();
    const status: TraceStatus = !finished ? 'aborted' : statusCode >= 400 || this.error ? 'error' : 'success';
    return {
      trace_id: this.id,
      route: this.route,
      routing_ms: this.routedAt === null ? null : Math.round(this.routedAt - this.startedAt),
      prompt_build_ms: null,
      adapter_ms: this.routedAt === null ? null : Math.round(now - this.routedAt),
      total_ms: Math.round(now - this.startedAt),
      status,
      error_message: this.error ?? (statusCode >= 400 ? `HTTP ${statusCode}` : null),
      project_root: null,
    };
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      trace?: Trace;
    }
  }
}

const ROUTES: [prefix: string, route: TraceRoute][] = [
  ['/v1/messages', 'anthropic'],
  ['/v1/chat/completions', 'openai'],
  ['/v1/completions', 'legacy'],
  ['/v1/responses', 'responses'],
];

export function routeOf(path: string): TraceRoute | null {
  return ROUTES.find(([prefix]) => path.startsWith(prefix))?.[1] ?? null;
}

let activeSink: TraceSink | null = null;

/** Send traces to `sink` from now on; `null` stops tracing. */
export function setTraceSink(sink: TraceSink | null): void {
  activeSink = sink;
}

/** Express middleware: give each model request a Trace and hand it to the sink when it ends. */
export function traceMiddleware(req: Request, res: Response, next: NextFunction): void {
  const sink = activeSink;
  const route = sink && req.method === 'POST' ? routeOf(req.path) : null;
  if (!sink || !route) return next();
  const trace = new Trace(route);
  req.trace = trace;
  res.setHeader('x-trace-id', trace.id);
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    sink(trace.toRow(res.statusCode, res.writableFinished));
  };
  res.on('finish', finish);
  res.on('close', finish);
  next();
}

/** A sink that INSERTs into `execution_traces`. Never throws. */
export function postgresTraceSink(pool: Pick<Pool, 'query'>): TraceSink {
  return (row) => {
    pool
      .query(
        `INSERT INTO execution_traces
           (trace_id, route, routing_ms, prompt_build_ms, adapter_ms, total_ms, status, error_message, project_root)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (trace_id) DO NOTHING`,
        [
          row.trace_id,
          row.route,
          row.routing_ms,
          row.prompt_build_ms,
          row.adapter_ms,
          row.total_ms,
          row.status,
          row.error_message,
          row.project_root,
        ],
      )
      .catch((error: unknown) => logger.warn('could not save execution trace', { trace_id: row.trace_id, error: String(error) }));
  };
}
