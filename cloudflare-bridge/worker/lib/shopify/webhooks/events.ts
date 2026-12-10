// The stored webhook deliveries: receive (verify, store, queue) and process
// (the queued job).

import { eq, sql } from "drizzle-orm";

import { openDatabase } from "../../../db/client";
import { shopifyWebhookEvents } from "bridge-app/db/schema";
import { enqueueJob } from "../../../jobs/enqueue";
import { resolveEnvironmentName } from "../../environment";
import { addTraceFields, currentTrace } from "../../trace";
import { shopifyAppConfigOf, shopifyFor } from "../shopifyApi";
import {
  newWorkBudget,
  WorkBudgetExceededError,
  type CreateJournal,
} from "./applyRecords";
import {
  handleDelivery,
  type Delivery,
  type DeliveryResult,
} from "./handleDelivery";

/** Path Shopify delivers webhooks to (`uri` in the app's TOML). */
export const WEBHOOK_PATH = "/api/shopify/webhooks";

/** Name of the queued job that applies one stored delivery. */
export const WEBHOOK_JOB_ACTION = "shopify:webhook";

/** Longest text kept in an event's `detail`. */
const DETAIL_LIMIT = 2000;

/**
 * A stored delivery that no job has started after this long was not queued
 * (the request died between storing and queueing). Shopify's next retry of
 * it queues it again.
 */
const UNQUEUED_AFTER_MILLISECONDS = 60 * 1000;

export type ReceiveResult = {
  status: 200 | 401 | 500 | 503;
  body: Record<string, unknown>;
};

/**
 * Verify a delivery, store it and queue its processing. Answers within
 * Shopify's time limit whatever the payload needs later. A delivery Shopify
 * sends twice is stored and queued once.
 */
export async function receiveWebhook(
  env: Env,
  request: Request
): Promise<ReceiveResult> {
  const config = shopifyAppConfigOf(env);
  if (!config) return { status: 503, body: { error: "NOT_CONFIGURED" } };

  const rawBody = await request.text();
  const check = await shopifyFor(config).webhooks.validate({
    rawBody,
    rawRequest: request,
  });
  if (!check.valid) {
    return { status: 401, body: { error: "INVALID_WEBHOOK" } };
  }

  // The library reports the topic in its registry spelling (ORDERS_CREATE);
  // the handlers use Shopify's own (orders/create).
  const topic = request.headers.get("x-shopify-topic")!;
  const triggeredAt =
    check.triggeredAt && !Number.isNaN(Date.parse(check.triggeredAt))
      ? new Date(check.triggeredAt)
      : null;
  const environment = resolveEnvironmentName(env, request.url);
  const database = openDatabase(env);
  // The request's trace becomes the delivery's: the job that applies it, and
  // what that job sets off, carry its id.
  const trace = currentTrace();
  if (trace) trace.origin = "webhook";
  addTraceFields({
    webhookId: check.webhookId,
    topic,
    shopDomain: check.domain,
  });

  const stored = await database
    .insert(shopifyWebhookEvents)
    .values({
      id: check.webhookId,
      eventId: "eventId" in check ? (check.eventId ?? null) : null,
      apiKey: config.apiKey,
      environment,
      shopDomain: check.domain,
      topic,
      apiVersion: check.apiVersion,
      triggeredAt,
      payload: rawBody,
      traceId: trace?.traceId ?? null,
      receivedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: shopifyWebhookEvents.id });
  if (stored.length === 0) {
    const existing = await loadWebhookEvent(env, check.webhookId);
    const neverStarted =
      existing?.status === "received" &&
      existing.attempts === 0 &&
      Date.now() - existing.receivedAt.getTime() > UNQUEUED_AFTER_MILLISECONDS;
    if (!neverStarted) return { status: 200, body: { duplicate: true } };
    // Queued now, in the trace the delivery got when it was stored.
    if (trace && existing.traceId) trace.traceId = existing.traceId;
  }

  try {
    await enqueueJob(env, environment, WEBHOOK_JOB_ACTION, {
      eventId: check.webhookId,
    });
  } catch (error) {
    // Not queued: forget a delivery stored just now, so that Shopify's retry
    // stores and queues it again.
    if (stored.length > 0) {
      await database
        .delete(shopifyWebhookEvents)
        .where(eq(shopifyWebhookEvents.id, check.webhookId));
    }
    console.error("Webhook could not be queued", {
      topic,
      message: error instanceof Error ? error.message : String(error),
    });
    return { status: 500, body: { error: "NOT_QUEUED" } };
  }
  return { status: 200, body: { received: true } };
}

const summaryOf = (result: DeliveryResult): string => {
  if (result.status === "skipped") return result.reason ?? "skipped";
  const counts = new Map<string, number>();
  for (const record of result.records) {
    const key = `${record.model} ${record.action}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => `${key} ×${count}`)
    .join(", ")
    .slice(0, DETAIL_LIMIT);
};

export const loadWebhookEvent = async (env: Env, eventId: string) =>
  (
    await openDatabase(env)
      .select()
      .from(shopifyWebhookEvents)
      .where(eq(shopifyWebhookEvents.id, eventId))
      .limit(1)
  )[0];

export const deliveryOf = (event: {
  apiKey: string;
  shopDomain: string;
  topic: string;
  payload: string;
  triggeredAt: Date | null;
}): Delivery => ({
  apiKey: event.apiKey,
  shopDomain: event.shopDomain,
  topic: event.topic,
  payloadText: event.payload,
  triggeredAt: event.triggeredAt,
});

/** Enough for a collection of 30,000 products. */
const MAXIMUM_CONTINUATIONS = 200;

/**
 * The queued job: apply a stored delivery and record the outcome on its row.
 * A failure is recorded and rethrown, so the queue retries the job.
 */
export async function processWebhookEvent(
  env: Env,
  eventId: string,
  /** How often the delivery was continued in a new job already. */
  continuations = 0
): Promise<{ status: string; detail: string }> {
  const database = openDatabase(env);
  const event = await loadWebhookEvent(env, eventId);
  if (!event) throw new Error(`Webhook event ${eventId} is not stored`);
  if (event.status === "processed" || event.status === "skipped") {
    return { status: event.status, detail: event.detail ?? "" };
  }

  await database
    .update(shopifyWebhookEvents)
    .set({ attempts: sql`${shopifyWebhookEvents.attempts} + 1` })
    .where(eq(shopifyWebhookEvents.id, eventId));

  // Create actions an earlier attempt started and did not finish.
  const pendingCreates = new Set(event.pendingCreates ?? []);
  const storePendingCreates = () =>
    database
      .update(shopifyWebhookEvents)
      .set({ pendingCreates: [...pendingCreates] })
      .where(eq(shopifyWebhookEvents.id, eventId));
  const creates: CreateJournal = {
    has: (key) => pendingCreates.has(key),
    add: async (key) => {
      pendingCreates.add(key);
      await storePendingCreates();
    },
    remove: async (key) => {
      pendingCreates.delete(key);
      await storePendingCreates();
    },
  };

  try {
    const result = await handleDelivery(env, deliveryOf(event), {
      creates,
      budget: newWorkBudget(),
    });
    const detail = summaryOf(result);
    await database
      .update(shopifyWebhookEvents)
      .set({ status: result.status, detail, processedAt: new Date() })
      .where(eq(shopifyWebhookEvents.id, eventId));
    return { status: result.status, detail };
  } catch (error) {
    // A delivery whose records never compare equal to what was just written
    // would be continued forever; past the limit it fails like any other.
    if (
      error instanceof WorkBudgetExceededError &&
      continuations < MAXIMUM_CONTINUATIONS
    ) {
      // More to write than one invocation may (a collection of thousands of
      // products): the rest in a new job, which finds what is written
      // unchanged.
      await enqueueJob(env, event.environment, WEBHOOK_JOB_ACTION, {
        eventId,
        continuations: continuations + 1,
      });
      return { status: "continued", detail: "" };
    }
    // A failed database statement's message carries the row's values, which
    // are customer data here. Only the database's own error text is kept,
    // and only that is passed on to the job's record and the logs.
    const cause = (error as { cause?: unknown }).cause;
    const message = (
      cause instanceof Error
        ? cause.message
        : error instanceof Error
          ? error.message.split("\n")[0]!
          : String(error)
    ).slice(0, DETAIL_LIMIT);
    await database
      .update(shopifyWebhookEvents)
      .set({ status: "failed", detail: message, processedAt: new Date() })
      .where(eq(shopifyWebhookEvents.id, eventId));
    throw new Error(message);
  }
}
