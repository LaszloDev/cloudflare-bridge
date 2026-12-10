import { and, eq, isNull, lte, ne, or, sql } from "drizzle-orm";

import { openDatabase } from "../db/client";
import { jobs } from "bridge-app/db/schema";
import { reportError } from "../lib/sentry";
import { newTraceId, runWithTrace } from "../lib/trace";
import {
  logSafeErrorCause,
  logSafeErrorMessage,
  workerLogger,
} from "../runtime/logger";
import { getJobHandler } from "./handlers";
import type { JobMessage } from "./message";

export type JobOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: string }
  // An earlier attempt still holds the job: nothing ran here, and the message
  // must come again once that attempt has ended or counts as dead.
  | {
      ok: false;
      error: string;
      stillRunning: true;
      /** When the holding attempt started. */
      runningSince: Date;
      retryAfterSeconds: number;
    };

/**
 * How long a "running" row keeps other attempts away. An attempt that has not
 * recorded an outcome after this time counts as dead, and the next delivery
 * runs the job again. It must be longer than any invocation can last: a queue
 * consumer invocation ends after 15 minutes at most (the forward of a job to
 * a Preview after 14), and a job must stay well below that (an action that
 * needs longer works in slices, each a job of its own).
 */
export const RUNNING_CLAIM_LIMIT_MS = 16 * 60 * 1000;

/** Added to a retry delay so the message arrives after the limit, not on it. */
const RETRY_MARGIN_SECONDS = 5;

export const isStillRunning = (
  outcome: JobOutcome
): outcome is Extract<JobOutcome, { stillRunning: true }> =>
  !outcome.ok && "stillRunning" in outcome;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const parseStoredResult = (stored: string | null): unknown => {
  if (stored === null) return null;
  try {
    return JSON.parse(stored);
  } catch {
    return null;
  }
};

/**
 * Run one job in THIS deployment and record the outcome on its `jobs` row.
 * The row is created here when the message did not come from `enqueueJob`.
 *
 * Queues deliver at least once, and a forwarded job's answer can get lost, so
 * the same message can arrive again. A job that already succeeded is not run
 * a second time: its stored result is returned. A job that an earlier attempt
 * is still running is not run beside it: the outcome says so, and the caller
 * has the message delivered again later.
 */
export async function processJob(
  env: Env,
  message: JobMessage
): Promise<JobOutcome> {
  const database = openDatabase(env);
  const startedAt = new Date();
  // For a message that names no trace and a row that has none: one id, kept
  // on the row, so that every attempt logs under the same one.
  const fallbackTraceId = message.traceId ?? newTraceId();

  // Claim the job: create the row, or move an existing row to "running" —
  // unless it already succeeded, or another attempt holds it.
  const deadClaimBefore = new Date(
    startedAt.getTime() - RUNNING_CLAIM_LIMIT_MS
  );
  const claimed = await database
    .insert(jobs)
    .values({
      id: message.jobId,
      action: message.action,
      params: JSON.stringify(message.params),
      environment: message.environment,
      traceId: fallbackTraceId,
      status: "running",
      attempts: 1,
      startedAt,
      createdAt: startedAt,
      updatedAt: startedAt,
    })
    .onConflictDoUpdate({
      target: jobs.id,
      set: {
        status: "running",
        attempts: sql`${jobs.attempts} + 1`,
        traceId: sql`coalesce(${jobs.traceId}, ${fallbackTraceId})`,
        startedAt,
        updatedAt: startedAt,
      },
      setWhere: and(
        ne(jobs.status, "succeeded"),
        or(
          ne(jobs.status, "running"),
          isNull(jobs.startedAt),
          lte(jobs.startedAt, deadClaimBefore)
        )
      ),
    })
    .returning({ id: jobs.id, traceId: jobs.traceId, attempts: jobs.attempts });

  if (claimed.length === 0) {
    const [existing] = await database
      .select({
        status: jobs.status,
        result: jobs.result,
        startedAt: jobs.startedAt,
      })
      .from(jobs)
      .where(eq(jobs.id, message.jobId));
    if (existing?.status === "running" && existing.startedAt) {
      const claimEndsAt = existing.startedAt.getTime() + RUNNING_CLAIM_LIMIT_MS;
      return {
        ok: false,
        error: `Job ${message.jobId} is still running (attempt started ${existing.startedAt.toISOString()})`,
        stillRunning: true,
        runningSince: existing.startedAt,
        retryAfterSeconds:
          Math.max(Math.ceil((claimEndsAt - startedAt.getTime()) / 1000), 0) +
          RETRY_MARGIN_SECONDS,
      };
    }
    if (existing?.status === "succeeded") {
      return { ok: true, result: parseStoredResult(existing.result) };
    }
    // Another attempt ended between the claim and this read (it failed, or
    // gave the row back). Not done: the queue delivers the message again.
    return {
      ok: false,
      error: `Job ${message.jobId} could not be claimed (status ${existing?.status ?? "unknown"})`,
    };
  }

  const handler = getJobHandler(message.action);
  // The job runs inside its trace, so that its log lines, the actions it
  // runs and the jobs it queues carry the trace id.
  const outcome = await runWithTrace(
    {
      traceId: claimed[0]!.traceId ?? fallbackTraceId,
      origin: "job",
      jobId: message.jobId,
      fields: { job: message.action },
    },
    async (): Promise<JobOutcome> => {
      let jobOutcome: JobOutcome;
      let errorCause: string | undefined;
      if (!handler) {
        jobOutcome = {
          ok: false,
          error: `No job handler for "${message.action}"`,
        };
      } else {
        try {
          jobOutcome = {
            ok: true,
            result: await handler(env, message.params),
          };
        } catch (error) {
          jobOutcome = { ok: false, error: errorMessage(error) };
          errorCause = logSafeErrorCause(error);
          reportError(error, {
            source: "job",
            tags: { attempt: claimed[0]!.attempts },
          });
        }
      }
      const fields = {
        event: "job",
        attempt: claimed[0]!.attempts,
        durationMs: Date.now() - startedAt.getTime(),
      };
      if (jobOutcome.ok) {
        workerLogger.info({ ...fields, outcome: "succeeded" }, "Job finished");
      } else {
        workerLogger.error(
          {
            ...fields,
            outcome: "failed",
            // The whole message is on the job's row; a log line gets what
            // is safe to keep there.
            error: logSafeErrorMessage(jobOutcome.error),
            errorCause,
          },
          "Job failed"
        );
      }
      return jobOutcome;
    }
  );

  const finishedAt = new Date();
  await database
    .update(jobs)
    .set(
      outcome.ok
        ? {
            status: "succeeded",
            result: JSON.stringify(outcome.result ?? null),
            error: null,
            finishedAt,
            updatedAt: finishedAt,
          }
        : {
            // "failed" is the state after the latest attempt; the queue may
            // still retry the message.
            status: "failed",
            error: outcome.error,
            finishedAt,
            updatedAt: finishedAt,
          }
    )
    // Only while this attempt holds the row: an attempt that outlived the
    // limit and was replaced must not overwrite its successor's state.
    .where(and(eq(jobs.id, message.jobId), eq(jobs.startedAt, startedAt)));

  return outcome;
}

/**
 * Mark a job failed whose last delivery found it still "running": no later
 * delivery will come to run it or to notice that the attempt died. An attempt
 * that is in fact alive still records its own outcome over this one.
 */
export async function failJobOutOfDeliveries(
  env: Env,
  jobId: string,
  runningSince: Date
): Promise<void> {
  const failedAt = new Date();
  await openDatabase(env)
    .update(jobs)
    .set({
      status: "failed",
      error: `The queue gave up on the job while the attempt started ${runningSince.toISOString()} had recorded no outcome`,
      finishedAt: failedAt,
      updatedAt: failedAt,
    })
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.status, "running"),
        eq(jobs.startedAt, runningSince)
      )
    );
}
