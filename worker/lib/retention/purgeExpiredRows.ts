// Retention: how long the Worker keeps its own bookkeeping rows. Stored
// webhook deliveries and job rows are for tracing and replaying; past these
// ages they are deleted, so the database does not grow without bound.

import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";

import { openDatabase } from "../../db/client";
import { jobs, shopifyWebhookEvents } from "bridge-app/db/schema";

/** Name of the job that deletes rows past their retention age. */
export const RETENTION_JOB_ACTION = "retention:purge";

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

/** Stored webhook deliveries, by when they were received. */
export const WEBHOOK_EVENT_RETENTION_DAYS = 30;
/** Jobs that succeeded, by when they finished. */
export const SUCCEEDED_JOB_RETENTION_DAYS = 30;
/**
 * Every other job (failed, or never finished), by its last change. Kept
 * longer, because a failure is what gets looked at later.
 */
export const UNFINISHED_JOB_RETENTION_DAYS = 90;

/** Rows per DELETE statement; D1 limits the work of one statement. */
const ROWS_PER_DELETE = 1000;
/** Upper bound of DELETE statements per table in one run. */
const MAX_DELETES_PER_RUN = 50;

export type RetentionResult = {
  webhookEvents: number;
  succeededJobs: number;
  unfinishedJobs: number;
  /** True when a table had more rows to delete than one run takes. */
  more: boolean;
};

const daysBefore = (now: Date, days: number) =>
  new Date(now.getTime() - days * DAY_MILLISECONDS);

/**
 * Run `deleteBatch` until it deletes less than a full batch. Resolves with
 * the rows deleted and whether the run stopped at its upper bound.
 */
async function deleteInBatches(
  deleteBatch: () => Promise<number>
): Promise<{ deleted: number; more: boolean }> {
  let deleted = 0;
  for (let round = 0; round < MAX_DELETES_PER_RUN; round += 1) {
    const deletedInRound = await deleteBatch();
    deleted += deletedInRound;
    if (deletedInRound < ROWS_PER_DELETE) return { deleted, more: false };
  }
  return { deleted, more: true };
}

/**
 * Delete webhook deliveries and jobs past their retention age. Rows of every
 * environment in the database are covered: the age alone decides.
 */
export async function purgeExpiredRows(
  env: Env,
  now: Date = new Date()
): Promise<RetentionResult> {
  const database = openDatabase(env);

  const webhookEvents = await deleteInBatches(async () => {
    const deletedRows = await database
      .delete(shopifyWebhookEvents)
      .where(
        inArray(
          shopifyWebhookEvents.id,
          database
            .select({ id: shopifyWebhookEvents.id })
            .from(shopifyWebhookEvents)
            .where(
              lt(
                shopifyWebhookEvents.receivedAt,
                daysBefore(now, WEBHOOK_EVENT_RETENTION_DAYS)
              )
            )
            .limit(ROWS_PER_DELETE)
        )
      )
      .returning({ id: shopifyWebhookEvents.id });
    return deletedRows.length;
  });

  const succeededJobs = await deleteInBatches(async () => {
    const deletedRows = await database
      .delete(jobs)
      .where(
        inArray(
          jobs.id,
          database
            .select({ id: jobs.id })
            .from(jobs)
            .where(
              and(
                eq(jobs.status, "succeeded"),
                lt(
                  sql`coalesce(${jobs.finishedAt}, ${jobs.updatedAt})`,
                  daysBefore(now, SUCCEEDED_JOB_RETENTION_DAYS).getTime()
                )
              )
            )
            .limit(ROWS_PER_DELETE)
        )
      )
      .returning({ id: jobs.id });
    return deletedRows.length;
  });

  const unfinishedJobs = await deleteInBatches(async () => {
    const deletedRows = await database
      .delete(jobs)
      .where(
        inArray(
          jobs.id,
          database
            .select({ id: jobs.id })
            .from(jobs)
            .where(
              and(
                ne(jobs.status, "succeeded"),
                lt(
                  jobs.updatedAt,
                  daysBefore(now, UNFINISHED_JOB_RETENTION_DAYS)
                )
              )
            )
            .limit(ROWS_PER_DELETE)
        )
      )
      .returning({ id: jobs.id });
    return deletedRows.length;
  });

  const result: RetentionResult = {
    webhookEvents: webhookEvents.deleted,
    succeededJobs: succeededJobs.deleted,
    unfinishedJobs: unfinishedJobs.deleted,
    more: webhookEvents.more || succeededJobs.more || unfinishedJobs.more,
  };
  console.log({ event: "retention", ...result });
  return result;
}
