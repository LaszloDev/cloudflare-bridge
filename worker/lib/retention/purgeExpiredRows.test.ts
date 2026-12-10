// Retention: which stored webhook deliveries and jobs a run deletes.

import { env } from "cloudflare:test";
import { inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { openDatabase } from "../../db/client";
import { jobs, shopifyWebhookEvents } from "bridge-app/db/schema";
import type { JobStatus } from "bridge-app/db/schema";
import { purgeExpiredRows } from "./purgeExpiredRows";

const database = openDatabase(env);
const now = new Date("2026-12-01T09:00:00Z");
const daysAgo = (days: number) =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

const insertJob = async (id: string, status: JobStatus, changedAt: Date) => {
  await database.insert(jobs).values({
    id,
    action: "ping",
    environment: "local",
    status,
    finishedAt:
      status === "succeeded" || status === "failed" ? changedAt : null,
    createdAt: changedAt,
    updatedAt: changedAt,
  });
};

const insertWebhookEvent = async (id: string, receivedAt: Date) => {
  await database.insert(shopifyWebhookEvents).values({
    id,
    apiKey: "test-api-key",
    environment: "local",
    shopDomain: "retention-test.myshopify.com",
    topic: "orders/updated",
    payload: "{}",
    status: "processed",
    receivedAt,
  });
};

describe("retention", () => {
  it("deletes webhook deliveries older than 30 days", async () => {
    await insertWebhookEvent("retention-webhook-old", daysAgo(31));
    await insertWebhookEvent("retention-webhook-recent", daysAgo(29));

    const result = await purgeExpiredRows(env, now);

    const remaining = await database
      .select({ id: shopifyWebhookEvents.id })
      .from(shopifyWebhookEvents)
      .where(
        inArray(shopifyWebhookEvents.id, [
          "retention-webhook-old",
          "retention-webhook-recent",
        ])
      );
    expect(remaining.map((event) => event.id)).toEqual([
      "retention-webhook-recent",
    ]);
    expect(result.webhookEvents).toBeGreaterThanOrEqual(1);
    expect(result.more).toBe(false);
  });

  it("keeps succeeded jobs 30 days and every other job 90 days", async () => {
    await insertJob("retention-succeeded-old", "succeeded", daysAgo(31));
    await insertJob("retention-succeeded-recent", "succeeded", daysAgo(29));
    await insertJob("retention-failed-old", "failed", daysAgo(91));
    await insertJob("retention-failed-recent", "failed", daysAgo(31));
    await insertJob("retention-queued-old", "queued", daysAgo(91));
    await insertJob("retention-queued-recent", "queued", daysAgo(31));

    const result = await purgeExpiredRows(env, now);

    const remaining = await database
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        inArray(jobs.id, [
          "retention-succeeded-old",
          "retention-succeeded-recent",
          "retention-failed-old",
          "retention-failed-recent",
          "retention-queued-old",
          "retention-queued-recent",
        ])
      );
    expect(remaining.map((job) => job.id).sort()).toEqual([
      "retention-failed-recent",
      "retention-queued-recent",
      "retention-succeeded-recent",
    ]);
    expect(result.succeededJobs).toBeGreaterThanOrEqual(1);
    expect(result.unfinishedJobs).toBeGreaterThanOrEqual(2);
  });
});
