// Job handlers by action name. A job queued with `api.enqueue(api.someAction)`
// runs that action through the runtime; other names are the built-in jobs
// registered here and the app's own jobs.

import { settings } from "bridge-app/settings";

import {
  purgeExpiredRows,
  RETENTION_JOB_ACTION,
} from "../lib/retention/purgeExpiredRows";
import {
  processWebhookEvent,
  WEBHOOK_JOB_ACTION,
} from "../lib/shopify/webhooks/events";
import {
  processSyncJob,
  RECONCILE_JOB_ACTION,
  reconcileAllShops,
  SYNC_JOB_ACTION,
} from "../lib/shopify/sync/runSync";
import type { JobHandler } from "../runtime/bridgeSettings";
import { isActionJob, runActionJob } from "../runtime/jobBridge";

export type { JobHandler };

const handlers = new Map<string, JobHandler>();

export const registerJobHandler = (action: string, handler: JobHandler) => {
  handlers.set(action, handler);
};

export const getJobHandler = (action: string): JobHandler | undefined => {
  const builtIn = handlers.get(action);
  if (builtIn) return builtIn;
  // The app's own jobs (its `jobs` setting).
  const ofApp = settings.jobs[action];
  if (ofApp) return ofApp;
  if (isActionJob(action)) {
    return (env, params) => runActionJob(env, action, params);
  }
  return undefined;
};

/** Round-trip check for the queue pipeline: echoes its params back. */
registerJobHandler("ping", async (env, params) => ({
  pong: true,
  environment: env.ENVIRONMENT,
  previewName: env.PREVIEW_NAME ?? null,
  echo: params,
}));

/** Apply one stored Shopify webhook delivery. */
registerJobHandler(WEBHOOK_JOB_ACTION, async (env, params) =>
  processWebhookEvent(
    env,
    String(params.eventId),
    Number(params.continuations ?? 0)
  )
);

/** One page of one model of a sync from Shopify. */
registerJobHandler(SYNC_JOB_ACTION, processSyncJob);

/** The nightly reconciliation: a sync of the last day for every shop. */
registerJobHandler(RECONCILE_JOB_ACTION, async (env) => reconcileAllShops(env));

/** The nightly retention run: delete webhook deliveries and jobs past age. */
registerJobHandler(RETENTION_JOB_ACTION, async (env) => purgeExpiredRows(env));
