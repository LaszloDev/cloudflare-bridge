import { eq } from "drizzle-orm";

import { openDatabase } from "../db/client";
import { jobs } from "bridge-app/db/schema";
import { currentTrace, newTraceId } from "../lib/trace";
import type { JobMessage } from "./message";

export type EnqueueOptions = {
  /** Wait this long before the job becomes deliverable (max 24 hours). */
  delaySeconds?: number;
};

/**
 * Queue a job for the environment that enqueues it. Writes the `jobs` row
 * first, so the returned id can be looked up at once. When the queue refuses
 * the message, the row is marked failed and the error is rethrown.
 */
export async function enqueueJob(
  env: Env,
  environment: string,
  action: string,
  params: Record<string, unknown> = {},
  options: EnqueueOptions = {}
): Promise<{ jobId: string }> {
  const database = openDatabase(env);
  const jobId = crypto.randomUUID();
  const now = new Date();
  // A job belongs to the trace that queues it; one queued outside any trace
  // starts its own.
  const trace = currentTrace();
  const traceId = trace?.traceId ?? newTraceId();

  await database.insert(jobs).values({
    id: jobId,
    action,
    params: JSON.stringify(params),
    environment,
    status: "queued",
    traceId,
    parentJobId: trace?.jobId ?? null,
    scheduledFor: options.delaySeconds
      ? new Date(now.getTime() + options.delaySeconds * 1000)
      : null,
    createdAt: now,
    updatedAt: now,
  });

  const message: JobMessage = { jobId, environment, action, params, traceId };
  try {
    await env.JOBS.send(message, { delaySeconds: options.delaySeconds });
  } catch (error) {
    const failedAt = new Date();
    await database
      .update(jobs)
      .set({
        status: "failed",
        error: `Could not queue the job: ${
          error instanceof Error ? error.message : String(error)
        }`,
        finishedAt: failedAt,
        updatedAt: failedAt,
      })
      .where(eq(jobs.id, jobId));
    throw error;
  }

  return { jobId };
}
