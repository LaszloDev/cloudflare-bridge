// Infrastructure tables: state the platform used to keep for us. Timestamps
// are integer epoch milliseconds, the convention for every table.

import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * One row per background job: the handle an action gets back from enqueueing
 * and the place its outcome is recorded. The queue message carries the id.
 */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    /** Name of the job handler (later: the global action) to run. */
    action: text("action").notNull(),
    /** JSON-encoded parameters. */
    params: text("params").notNull().default("{}"),
    /** "production", "local", or the Preview name the job belongs to. */
    environment: text("environment").notNull(),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    /** JSON-encoded return value of the last successful run. */
    result: text("result"),
    /** Message of the last failure. */
    error: text("error"),
    /** The trace the job belongs to (cloudflare-bridge/worker/lib/trace.ts). */
    traceId: text("trace_id"),
    /** The job that queued this one, when a job did. */
    parentJobId: text("parent_job_id"),
    scheduledFor: integer("scheduled_for", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("jobs_status_idx").on(table.status),
    index("jobs_action_idx").on(table.action),
    index("jobs_trace_id_idx").on(table.traceId),
  ]
);

export type Job = typeof jobs.$inferSelect;

/**
 * The highest id ever handed out per model table. A new row's id comes from
 * here, so the id of a deleted row is never given to another row — links,
 * queued jobs and open browser tabs that still hold the old id cannot end up
 * pointing at a different record.
 */
export const idSequences = sqliteTable("id_sequences", {
  tableName: text("table_name").primaryKey(),
  lastId: integer("last_id").notNull(),
});

/**
 * The offline Admin API token of each shop, per Shopify app. Previews of
 * different developer apps share one database, so the app's client id is part
 * of the key. Never exposed through the model API (no `<model>Rules` export).
 */
export const shopifyCredentials = sqliteTable(
  "shopify_credentials",
  {
    apiKey: text("api_key").notNull(),
    shopDomain: text("shop_domain").notNull(),
    /** The shop's numeric Shopify id, as stored in `shopify_shop.id`. */
    shopId: text("shop_id").notNull(),
    accessToken: text("access_token").notNull(),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshToken: text("refresh_token"),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.apiKey, table.shopDomain] }),
    index("shopify_credentials_shop_id_idx").on(table.apiKey, table.shopId),
  ]
);

export type ShopifyCredentials = typeof shopifyCredentials.$inferSelect;

export const WEBHOOK_EVENT_STATUSES = [
  "received",
  "processed",
  "skipped",
  "failed",
] as const;

export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number];

/**
 * One row per Shopify webhook delivery. The request handler stores the
 * delivery and answers Shopify at once; a queued job reads the row and applies
 * it. The primary key is Shopify's delivery id, so a delivery Shopify repeats
 * is stored once. The payload is kept for the retry and for replaying a
 * delivery after a fix. Never exposed through the model API.
 */
export const shopifyWebhookEvents = sqliteTable(
  "shopify_webhook_events",
  {
    /** `X-Shopify-Webhook-Id`. */
    id: text("id").primaryKey(),
    /** `X-Shopify-Event-Id`: the same for every delivery of one event. */
    eventId: text("event_id"),
    /** Client id of the Shopify app the delivery was signed for. */
    apiKey: text("api_key").notNull(),
    /** "production", "local", or the Preview that received the delivery. */
    environment: text("environment").notNull(),
    shopDomain: text("shop_domain").notNull(),
    /** As Shopify sends it, for example `orders/updated`. */
    topic: text("topic").notNull(),
    apiVersion: text("api_version"),
    /** `X-Shopify-Triggered-At`: when the change happened in Shopify. */
    triggeredAt: integer("triggered_at", { mode: "timestamp_ms" }),
    /** The request body, as received. */
    payload: text("payload").notNull(),
    status: text("status", { enum: WEBHOOK_EVENT_STATUSES })
      .notNull()
      .default("received"),
    /** Why the delivery was skipped, or the message of the last failure. */
    detail: text("detail"),
    attempts: integer("attempts").notNull().default(0),
    /**
     * Records (`<model>:<id>`) whose create action started and has not
     * finished. After a failure the retry runs those create actions again
     * instead of an update, so their `onSuccess` is not lost.
     */
    pendingCreates: text("pending_creates", { mode: "json" }).$type<string[]>(),
    /** The trace the delivery started (cloudflare-bridge/worker/lib/trace.ts). */
    traceId: text("trace_id"),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
    processedAt: integer("processed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("shopify_webhook_events_status_idx").on(table.status),
    index("shopify_webhook_events_shop_topic_idx").on(
      table.shopDomain,
      table.topic
    ),
    index("shopify_webhook_events_received_at_idx").on(table.receivedAt),
  ]
);

export type ShopifyWebhookEvent = typeof shopifyWebhookEvents.$inferSelect;
