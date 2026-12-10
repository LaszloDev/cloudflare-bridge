// Cron Triggers: what the Worker does on a schedule. The schedules themselves
// are in `wrangler.jsonc` (`triggers.crons`); each one is matched here by its
// expression: the two below, and the app's own (its `schedules` setting).
//
// Cloudflare runs cron triggers on the top-level deployment only. While that
// deployment carries no Shopify app (before cutover) nothing is queued, so
// the schedules start working the moment it gets its client id and secret.

import { settings } from "bridge-app/settings";

import { enqueueJob } from "./jobs/enqueue";
import { resolveEnvironmentName } from "./lib/environment";
import { newTraceId, runWithTrace } from "./lib/trace";
import { shopifyAppConfigOf } from "./lib/shopify/shopifyApi";
import { RETENTION_JOB_ACTION } from "./lib/retention/purgeExpiredRows";
import { RECONCILE_JOB_ACTION } from "./lib/shopify/sync/runSync";
import type { ScheduledJob } from "./runtime/bridgeSettings";

/**
 * Every night at 08:49 UTC (03:49 or 04:49 in New York): the sync of the
 * last 25 hours for every shop, which catches what a missed webhook left
 * behind. Must equal the entry in `wrangler.jsonc`.
 */
export const NIGHTLY_RECONCILIATION_CRON = "49 8 * * *";

/**
 * Every night at 09:19 UTC: delete stored webhook deliveries and jobs past
 * their retention age (cloudflare-bridge/worker/lib/retention/purgeExpiredRows.ts). Must equal
 * the entry in `wrangler.jsonc`.
 */
export const NIGHTLY_RETENTION_CRON = "19 9 * * *";

/** The bridge's own schedules; the app's are its `schedules` setting. */
const BUILT_IN_JOB_BY_CRON: Readonly<Record<string, ScheduledJob>> = {
  [NIGHTLY_RECONCILIATION_CRON]: { action: RECONCILE_JOB_ACTION },
  [NIGHTLY_RETENTION_CRON]: { action: RETENTION_JOB_ACTION },
};

/** Queue the job of the schedule that fired. Resolves with its job id. */
export async function handleScheduled(
  controller: Pick<ScheduledController, "cron">,
  env: Env
): Promise<{ jobId: string } | undefined> {
  if (!shopifyAppConfigOf(env)) return undefined;
  const job =
    BUILT_IN_JOB_BY_CRON[controller.cron] ?? settings.schedules[controller.cron];
  if (!job) {
    console.error("No job for cron schedule", { cron: controller.cron });
    return undefined;
  }
  // Each firing is a trace of its own; the job and what it sets off carry it.
  return runWithTrace(
    {
      traceId: newTraceId(),
      origin: "cron",
      fields: { cron: controller.cron },
    },
    () =>
      enqueueJob(env, resolveEnvironmentName(env), job.action, job.params)
  );
}
