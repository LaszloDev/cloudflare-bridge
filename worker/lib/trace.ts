// The trace: one id for everything a single cause sets off. A webhook
// delivery, a request of the admin app, a cron trigger or a sync starts a
// trace; the jobs it queues, the jobs those queue, and every model and global
// action that runs along the way carry the same id.
//
// The id is on every line the logger writes (Workers Logs) and in the rows
// that record the work: `jobs`, `shopify_webhook_events`, `shopify_sync`.
// Asking for one trace id therefore answers "what did this webhook cause".
// Cloudflare's own tracing stops at a queue; this id does not, because it
// travels inside the queue message.
//
// It is kept in AsyncLocalStorage, apart from the request scope, because jobs
// are queued and log lines are written outside a scope too.

import { AsyncLocalStorage } from "node:async_hooks";

export type Trace = {
  traceId: string;
  /** What started this part of the trace: `webhook`, `request`, `job`, `cron`. */
  origin: string;
  /** The job that is running, if this part of the trace is a job. */
  jobId?: string;
  /** More fields for every log line: the topic, the job's action, the shop. */
  fields: Record<string, unknown>;
};

const storage = new AsyncLocalStorage<Trace>();

export const newTraceId = (): string => crypto.randomUUID();

export const currentTrace = (): Trace | undefined => storage.getStore();

/** Run `callback` as part of a trace. */
export const runWithTrace = <Result>(
  trace: Trace,
  callback: () => Promise<Result>
): Promise<Result> => storage.run(trace, callback);

/** Add fields to the log lines of the running trace (the shop, once known). */
export const addTraceFields = (fields: Record<string, unknown>): void => {
  const trace = storage.getStore();
  if (trace) Object.assign(trace.fields, fields);
};

/** What the running trace adds to a log line; empty outside a trace. */
export const traceLogFields = (): Record<string, unknown> => {
  const trace = storage.getStore();
  if (!trace) return {};
  return {
    traceId: trace.traceId,
    origin: trace.origin,
    ...(trace.jobId ? { jobId: trace.jobId } : {}),
    ...trace.fields,
  };
};
