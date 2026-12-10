// Webhook ingestion: verification, storage and queueing of a delivery, and
// what a delivery writes for each kind of topic.

import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "../../../app";
import { openDatabase } from "../../../db/client";
import { jobs, shopifyWebhookEvents } from "bridge-app/db/schema";
import { processJob } from "../../../jobs/process";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../../runtime/runtime";
import { runInScope } from "../../../runtime/scope";
import { findCredentialsByDomain, saveOfflineToken } from "../credentials";
import { applyRecord, type CreateJournal } from "./applyRecords";
import {
  processWebhookEvent,
  WEBHOOK_JOB_ACTION,
  WEBHOOK_PATH,
} from "./events";
import { handleDelivery, type DeliveryResult } from "./handleDelivery";
import { mapPayload } from "./mapPayload";
import { shopifyOrderResource } from "../catalog";

const database = openDatabase(env);

/**
 * No action files: the order's own actions (gift cards, events) are not what
 * the tests of nested records are about.
 */
const nestedRegistry = { globalActions: {}, modelActions: {} };

const SHOP_DOMAIN = "webhooks.myshopify.com";
const SHOP_ID = "7700";

const base64Hmac = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body)
  );
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
};

const deliver = async (
  topic: string,
  payload: unknown,
  overrides: { webhookId?: string; hmac?: string; shopDomain?: string } = {}
) => {
  const body = JSON.stringify(payload);
  const webhookId = overrides.webhookId ?? crypto.randomUUID();
  const response = await app.request(
    WEBHOOK_PATH,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-topic": topic,
        "x-shopify-shop-domain": overrides.shopDomain ?? SHOP_DOMAIN,
        "x-shopify-api-version": "2026-10",
        "x-shopify-webhook-id": webhookId,
        "x-shopify-event-id": crypto.randomUUID(),
        "x-shopify-triggered-at": new Date().toISOString(),
        "x-shopify-hmac-sha256":
          overrides.hmac ?? (await base64Hmac(env.SHOPIFY_API_SECRET, body)),
      },
      body,
    },
    env
  );
  return { response, webhookId };
};

/** The api of a scope without a signed-in shop, for looking at stored rows. */
const withApi = async <Result>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  callback: (api: any) => Promise<Result>
): Promise<Result> => {
  const scope = createScope(createRuntime(env, { registry: actionRegistry }));
  return runInScope(scope, () => callback(scope.api));
};

const ensureShop = async (shopId = SHOP_ID, shopDomain = SHOP_DOMAIN) => {
  await withApi((api) =>
    api.internal.shopifyShop.upsert({
      id: shopId,
      myshopifyDomain: shopDomain,
      state: { created: "installed" },
    })
  );
  await saveOfflineToken(
    database,
    env.SHOPIFY_API_KEY,
    { shopDomain, shopId },
    {
      accessToken: "shpua_test",
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: "shprt_test",
      refreshTokenExpiresAt: Date.now() + 86_400_000,
      scope: "read_orders",
    }
  );
};

const handle = (
  topic: string,
  payload: unknown,
  options: { dryRun?: boolean; shopDomain?: string } = {}
): Promise<DeliveryResult> =>
  handleDelivery(
    env,
    {
      apiKey: env.SHOPIFY_API_KEY,
      shopDomain: options.shopDomain ?? SHOP_DOMAIN,
      topic,
      payloadText: JSON.stringify(payload),
    },
    { dryRun: options.dryRun }
  );

const customerPayload = (overrides: Record<string, unknown> = {}) => ({
  id: 880001,
  email: "buyer@example.com",
  first_name: "Ada",
  last_name: "Buyer",
  state: "enabled",
  verified_email: true,
  tax_exempt: false,
  created_at: "2026-11-01T10:00:00-05:00",
  updated_at: "2026-11-02T10:00:00-05:00",
  default_address: { id: 990001 },
  addresses: [
    { id: 990001, customer_id: 880001, city: "Ottawa", zip: "K1A 0B1" },
    { id: 990002, customer_id: 880001, city: "Toronto", zip: "M5H 2N2" },
  ],
  ...overrides,
});

/** Shopify's answer to every Admin API call of the test. */
const answerAdminApi = (answer: () => Response) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());

/**
 * What the Admin API answers unless a test says otherwise: the fields a
 * webhook delivery makes the handling read, and "gone" for a record a delete
 * topic asks about.
 */
const answerAdminApiByDefault = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    if (query.includes("CustomerOrderSummary")) {
      return Response.json({
        data: {
          customer: {
            numberOfOrders: "3",
            lastOrder: { id: "gid://shopify/Order/440001" },
          },
        },
      });
    }
    if (query.includes("FulfillmentDisplayStatus")) {
      return Response.json({
        data: { fulfillment: { displayStatus: "FULFILLED" } },
      });
    }
    return Response.json({ data: { node: null, draftOrder: null } });
  });

beforeEach(() => {
  answerAdminApiByDefault();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe(`POST ${WEBHOOK_PATH}`, () => {
  it("refuses a delivery with a wrong signature", async () => {
    const { response, webhookId } = await deliver(
      "customers/update",
      customerPayload(),
      { hmac: await base64Hmac("another-secret", "{}") }
    );
    expect(response.status).toBe(401);
    expect(
      await database
        .select()
        .from(shopifyWebhookEvents)
        .where(eq(shopifyWebhookEvents.id, webhookId))
    ).toHaveLength(0);
  });

  it("stores a verified delivery and queues its processing", async () => {
    const { response, webhookId } = await deliver(
      "customers/update",
      customerPayload()
    );
    expect(response.status).toBe(200);

    const [event] = await database
      .select()
      .from(shopifyWebhookEvents)
      .where(eq(shopifyWebhookEvents.id, webhookId));
    expect(event).toMatchObject({
      topic: "customers/update",
      shopDomain: SHOP_DOMAIN,
      apiKey: env.SHOPIFY_API_KEY,
      environment: "local",
      status: "received",
    });
    expect(JSON.parse(event!.payload).id).toBe(880001);

    const queued = await database
      .select()
      .from(jobs)
      .where(eq(jobs.action, WEBHOOK_JOB_ACTION));
    expect(
      queued.some((job) => JSON.parse(job.params).eventId === webhookId)
    ).toBe(true);
  });

  it("stores and queues a repeated delivery once", async () => {
    const first = await deliver("customers/update", customerPayload());
    const second = await deliver("customers/update", customerPayload(), {
      webhookId: first.webhookId,
    });
    expect(second.response.status).toBe(200);
    expect(await second.response.json()).toEqual({ duplicate: true });

    const queued = await database
      .select()
      .from(jobs)
      .where(eq(jobs.action, WEBHOOK_JOB_ACTION));
    expect(
      queued.filter((job) => JSON.parse(job.params).eventId === first.webhookId)
    ).toHaveLength(1);
  });
});

describe("a stored delivery that was never queued", () => {
  it("is queued when Shopify sends it again", async () => {
    const webhookId = crypto.randomUUID();
    await database.insert(shopifyWebhookEvents).values({
      id: webhookId,
      apiKey: env.SHOPIFY_API_KEY,
      environment: "local",
      shopDomain: SHOP_DOMAIN,
      topic: "customers/update",
      payload: JSON.stringify(customerPayload()),
      receivedAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    const { response } = await deliver("customers/update", customerPayload(), {
      webhookId,
    });
    expect(response.status).toBe(200);
    const queued = await database
      .select()
      .from(jobs)
      .where(eq(jobs.action, WEBHOOK_JOB_ACTION));
    expect(
      queued.filter((job) => JSON.parse(job.params).eventId === webhookId)
    ).toHaveLength(1);
  });
});

describe("processWebhookEvent", () => {
  it("applies a stored delivery and records the outcome", async () => {
    await ensureShop();
    const { webhookId } = await deliver(
      "customers/update",
      customerPayload({ id: 880010, addresses: [], default_address: null })
    );
    const outcome = await processWebhookEvent(env, webhookId);
    expect(outcome.status).toBe("processed");

    const [event] = await database
      .select()
      .from(shopifyWebhookEvents)
      .where(eq(shopifyWebhookEvents.id, webhookId));
    expect(event).toMatchObject({ status: "processed", attempts: 1 });
    expect(event!.detail).toContain("shopifyCustomer create");

    // A second run of the same job changes nothing.
    await processWebhookEvent(env, webhookId);
    const [again] = await database
      .select()
      .from(shopifyWebhookEvents)
      .where(eq(shopifyWebhookEvents.id, webhookId));
    expect(again!.attempts).toBe(1);
  });

  it("marks a topic without handling as skipped", async () => {
    await ensureShop();
    const { webhookId } = await deliver("carts/update", { id: "abc" });
    const outcome = await processWebhookEvent(env, webhookId);
    expect(outcome.status).toBe("skipped");
  });

  it("skips a delivery for a shop this environment does not know", async () => {
    const result = await handle("customers/update", customerPayload(), {
      shopDomain: "stranger.myshopify.com",
    });
    expect(result).toMatchObject({ status: "skipped" });
  });
});

describe("a resource delivery", () => {
  it("writes the record and the records it owns", async () => {
    await ensureShop();
    const result = await handle("customers/create", customerPayload());
    expect(result.status).toBe("processed");

    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880001");
      expect(customer).toMatchObject({
        email: "buyer@example.com",
        firstName: "Ada",
        shopifyState: "enabled",
        verifiedEmail: true,
        shopId: SHOP_ID,
        defaultAddressId: "990001",
      });
      expect(customer.shopifyUpdatedAt.toISOString()).toBe(
        "2026-11-02T15:00:00.000Z"
      );
      const addresses = await api.internal.shopifyCustomerAddress.findMany({
        filter: { shopifyCustomerId: { equals: "880001" } },
      });
      expect(
        addresses.map((address: { zipCode: string }) => address.zipCode).sort()
      ).toEqual(["K1A 0B1", "M5H 2N2"]);
    });
  });

  it("updates listed children and deletes the ones Shopify dropped", async () => {
    await ensureShop();
    await handle("customers/create", customerPayload({ id: 880002 }));
    const result = await handle(
      "customers/update",
      customerPayload({
        id: 880002,
        updated_at: "2026-11-03T10:00:00-05:00",
        addresses: [
          { id: 990001, customer_id: 880002, city: "Gatineau", zip: "J8X" },
        ],
      })
    );
    expect(
      result.records.map((record) => `${record.model} ${record.action}`)
    ).toEqual([
      "shopifyCustomer update",
      "shopifyCustomerAddress update",
      "shopifyCustomerAddress delete",
    ]);
    await withApi(async (api) => {
      const addresses = await api.internal.shopifyCustomerAddress.findMany({
        filter: { shopifyCustomerId: { equals: "880002" } },
      });
      expect(addresses).toHaveLength(1);
      expect(addresses[0].city).toBe("Gatineau");
    });
  });

  it("leaves fields alone that the payload does not carry", async () => {
    await ensureShop();
    await withApi((api) =>
      api.internal.shopifyCustomer.upsert({
        id: "880003",
        shop: { _link: SHOP_ID },
        note: "kept",
        phone: "+15550100",
      })
    );
    await handle("customers/update", {
      id: 880003,
      email: "new@example.com",
      phone: null,
    });
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880003");
      expect(customer).toMatchObject({
        email: "new@example.com",
        note: "kept",
        phone: null,
      });
    });
  });

  it("writes a payload key when the model has a column of that name", async () => {
    await ensureShop();
    await handle("customers/create", {
      id: 880008,
      email: "columns@example.com",
      // Not in Shopify's sample payload of the topic; the model has the
      // column, so a payload that carries it is stored.
      multipass_identifier: "from-payload",
      // No column: dropped.
      marketing_opt_in_level: "single_opt_in",
    });
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880008");
      expect(customer).toMatchObject({
        email: "columns@example.com",
        multipassIdentifier: "from-payload",
      });
    });
  });

  it("ignores a delivery older than the stored record", async () => {
    await ensureShop();
    await handle("customers/create", customerPayload({ id: 880004 }));
    const result = await handle(
      "customers/update",
      customerPayload({
        id: 880004,
        first_name: "Old",
        updated_at: "2026-11-01T09:00:00-05:00",
      })
    );
    expect(result.records).toEqual([
      { model: "shopifyCustomer", id: "880004", action: "stale" },
    ]);
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880004");
      expect(customer.firstName).toBe("Ada");
    });
  });

  it("reports differences in a dry run and writes nothing", async () => {
    await ensureShop();
    await handle("customers/create", customerPayload({ id: 880005 }));
    const result = await handle(
      "customers/update",
      customerPayload({ id: 880005, first_name: "Grace" }),
      { dryRun: true }
    );
    expect(result.records[0]).toMatchObject({
      model: "shopifyCustomer",
      action: "update",
      differences: { firstName: { stored: "Ada", mapped: "Grace" } },
    });
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880005");
      expect(customer.firstName).toBe("Ada");
    });
  });

  it("turns the tag string of a product into a list", async () => {
    await ensureShop();
    await handle("products/update", {
      id: 660001,
      title: "Panel Bed",
      body_html: "<p>Oak</p>",
      tags: "amish, bed,  oak ",
      status: "active",
      updated_at: "2026-11-02T10:00:00-05:00",
      variants: [
        { id: 661001, product_id: 660001, price: "4254.00", position: 1 },
      ],
    });
    await withApi(async (api) => {
      const product = await api.internal.shopifyProduct.findOne("660001");
      expect(product).toMatchObject({
        title: "Panel Bed",
        body: "<p>Oak</p>",
        tags: ["amish", "bed", "oak"],
      });
      const variant =
        await api.internal.shopifyProductVariant.findOne("661001");
      expect(variant).toMatchObject({ productId: "660001", price: "4254.00" });
    });
  });

  it("matches fulfillment line items by their order line item", async () => {
    await ensureShop();
    const payload = {
      id: 550001,
      order_id: 440001,
      status: "success",
      name: "#1001.1",
      updated_at: "2026-11-02T10:00:00-05:00",
      line_items: [
        {
          id: 330001,
          quantity: 1,
          admin_graphql_api_id: "gid://shopify/LineItem/330001",
        },
        { id: 330002, quantity: 2 },
      ],
    };
    await handle("fulfillments/create", payload);
    await handle("fulfillments/update", {
      ...payload,
      updated_at: "2026-11-02T11:00:00-05:00",
      line_items: [{ id: 330001, quantity: 3 }],
    });
    await withApi(async (api) => {
      const lineItems = await api.internal.shopifyFulfillmentLineItem.findMany({
        filter: { fulfillmentId: { equals: "550001" } },
      });
      expect(lineItems).toHaveLength(1);
      expect(lineItems[0]).toMatchObject({
        orderLineItemId: "330001",
        quantity: 3,
        adminGraphqlApiId: null,
      });
    });
  });

  it("deletes a record and what it owns on a delete topic", async () => {
    await ensureShop();
    await handle("customers/create", customerPayload({ id: 880006 }));
    answerAdminApi(() => Response.json({ data: { node: null } }));
    const result = await handle("customers/delete", { id: 880006 });
    expect(
      result.records.map((record) => `${record.model} ${record.action}`)
    ).toEqual([
      "shopifyCustomerAddress delete",
      "shopifyCustomerAddress delete",
      "shopifyCustomer delete",
    ]);
    await withApi(async (api) => {
      expect(
        await api.internal.shopifyCustomer.maybeFindOne("880006")
      ).toBeNull();
    });
  });
});

describe("fields no payload carries", () => {
  it("are read from the Admin API when the resource is delivered", async () => {
    await ensureShop();
    await handle("customers/update", customerPayload({ id: 880030 }));
    await handle("fulfillments/create", {
      id: 550030,
      order_id: 440030,
      status: "success",
      line_items: [],
    });
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880030");
      expect(customer).toMatchObject({
        numberOfOrders: 3,
        lastOrderId: "440001",
      });
      const fulfillment =
        await api.internal.shopifyFulfillment.findOne("550030");
      expect(fulfillment.displayStatus).toBe("FULFILLED");
    });
  });
});

describe("a resource nested in another resource's payload", () => {
  const orderWithCustomer = (customer: Record<string, unknown>) => ({
    id: 440040,
    name: "#1040",
    updated_at: "2026-11-05T10:00:00-05:00",
    customer: { id: 880040, ...customer },
    line_items: [],
  });

  it("is written as its own record, and the parent links to it", async () => {
    await ensureShop();
    const scope = createScope(createRuntime(env, { registry: nestedRegistry }));
    const outcomes = await runInScope(scope, async () => {
      await scope.connections.shopify.setCurrentShop(SHOP_ID);
      const record = mapPayload(
        { metadata: scope.runtime.metadata, shopId: SHOP_ID },
        shopifyOrderResource,
        orderWithCustomer({
          email: "nested@example.com",
          first_name: "Nested",
          updated_at: "2026-11-05T10:00:00-05:00",
        })
      )!;
      return applyRecord(scope, record, {
        trigger: { type: "shopify_webhook" },
      });
    });
    expect(
      outcomes.map((outcome) => `${outcome.model} ${outcome.action}`)
    ).toEqual(["shopifyCustomer create", "shopifyOrder create"]);
    await withApi(async (api) => {
      const order = await api.internal.shopifyOrder.findOne("440040");
      expect(order.customerId).toBe("880040");
      const customer = await api.internal.shopifyCustomer.findOne("880040");
      expect(customer).toMatchObject({
        email: "nested@example.com",
        firstName: "Nested",
        shopId: SHOP_ID,
      });
    });
  });

  it("does not overwrite a newer stored record", async () => {
    await ensureShop();
    await handle(
      "customers/update",
      customerPayload({
        id: 880041,
        first_name: "Newer",
        updated_at: "2026-11-06T10:00:00-05:00",
      })
    );
    const scope = createScope(createRuntime(env, { registry: nestedRegistry }));
    const outcomes = await runInScope(scope, async () => {
      await scope.connections.shopify.setCurrentShop(SHOP_ID);
      const record = mapPayload(
        { metadata: scope.runtime.metadata, shopId: SHOP_ID },
        shopifyOrderResource,
        {
          id: 440041,
          updated_at: "2026-11-06T11:00:00-05:00",
          customer: {
            id: 880041,
            first_name: "Older",
            updated_at: "2026-11-05T10:00:00-05:00",
          },
        }
      )!;
      return applyRecord(scope, record, {
        trigger: { type: "shopify_webhook" },
      });
    });
    expect(outcomes[0]).toMatchObject({
      model: "shopifyCustomer",
      action: "stale",
    });
    await withApi(async (api) => {
      const customer = await api.internal.shopifyCustomer.findOne("880041");
      expect(customer.firstName).toBe("Newer");
    });
  });
});

describe("a delivery that does not match its topic", () => {
  it("keeps a record Shopify still has when a delete topic names it", async () => {
    await ensureShop();
    await handle("customers/create", customerPayload({ id: 880007 }));
    answerAdminApi(() =>
      Response.json({
        data: { node: { id: "gid://shopify/Customer/880007" } },
      })
    );
    const result = await handle("customers/delete", { id: 880007 });
    expect(result).toMatchObject({
      status: "skipped",
      reason: "Shopify still has this record",
    });
    await withApi(async (api) => {
      expect(
        await api.internal.shopifyCustomer.maybeFindOne("880007")
      ).not.toBeNull();
    });
  });

  it("skips a payload of another resource", async () => {
    await ensureShop();
    const result = await handle("customers/update", {
      id: 440099,
      admin_graphql_api_id: "gid://shopify/Order/440099",
      email: "buyer@example.com",
    });
    expect(result.status).toBe("skipped");
    await withApi(async (api) => {
      expect(
        await api.internal.shopifyCustomer.maybeFindOne("440099")
      ).toBeNull();
    });
  });
});

describe("a create action that fails after storing its record", () => {
  it("runs again on the retry, so its onSuccess completes", async () => {
    await ensureShop();
    let onSuccessCalls = 0;
    const registry = {
      globalActions: {},
      modelActions: {
        shopifyCustomer: {
          create: async () => ({
            options: { actionType: "create" as const },
            onSuccess: async () => {
              onSuccessCalls += 1;
              if (onSuccessCalls === 1) throw new Error("queue unavailable");
            },
          }),
          update: async () => ({
            options: { actionType: "update" as const },
            onSuccess: async () => {
              throw new Error("update must not run for an unfinished create");
            },
          }),
        },
      },
    };
    const pending = new Set<string>();
    const creates: CreateJournal = {
      has: (key) => pending.has(key),
      add: async (key) => void pending.add(key),
      remove: async (key) => void pending.delete(key),
    };
    const attempt = () => {
      const scope = createScope(createRuntime(env, { registry }));
      return runInScope(scope, async () => {
        await scope.connections.shopify.setCurrentShop(SHOP_ID);
        return applyRecord(
          scope,
          {
            model: "shopifyCustomer",
            id: "880020",
            fields: { email: "retry@example.com", shopId: SHOP_ID },
            shopifyUpdatedAt: undefined,
            children: [],
            linked: [],
          },
          { trigger: { type: "shopify_webhook" }, creates }
        );
      });
    };

    await expect(attempt()).rejects.toThrow("queue unavailable");
    expect([...pending]).toEqual(["shopifyCustomer:880020"]);

    const outcomes = await attempt();
    expect(outcomes[0]).toMatchObject({ action: "create", id: "880020" });
    expect(onSuccessCalls).toBe(2);
    expect(pending.size).toBe(0);
  });
});

describe("fulfillment order topics", () => {
  it("reads each named fulfillment order from the Admin API", async () => {
    await ensureShop();
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const { variables } = JSON.parse(String(init?.body));
      requested.push(variables.id);
      return Response.json({
        data: {
          fulfillmentOrder: {
            id: variables.id,
            status: "OPEN",
            order: { id: "gid://shopify/Order/440002" },
            destination: {
              id: "gid://shopify/FulfillmentOrderDestination/770001",
              city: "Ottawa",
              countryCode: "CA",
              zip: "K1A 0B1",
            },
            deliveryMethod: {
              id: "gid://shopify/DeliveryMethod/780001",
              methodType: "SHIPPING",
              presentedName: "Shipping",
              additionalInformation: { instructions: null, phone: null },
            },
            fulfillmentHolds: [],
            merchantRequests: { nodes: [], pageInfo: { hasNextPage: false } },
            lineItems: {
              nodes: [
                {
                  id: "gid://shopify/FulfillmentOrderLineItem/790001",
                  totalQuantity: 2,
                  remainingQuantity: 2,
                  requiresShipping: true,
                  productTitle: "Panel Bed",
                  weight: { unit: "POUNDS", value: 210 },
                  warnings: [],
                  financialSummaries: [],
                  lineItem: { id: "gid://shopify/LineItem/330010" },
                  variant: { id: "gid://shopify/ProductVariant/661001" },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      });
    });

    const result = await handle("fulfillment_orders/order_routing_complete", {
      fulfillment_order: {
        id: "gid://shopify/FulfillmentOrder/760001",
        status: "open",
      },
    });
    expect(requested).toEqual(["gid://shopify/FulfillmentOrder/760001"]);
    expect(result.status).toBe("processed");

    await withApi(async (api) => {
      const fulfillmentOrder =
        await api.internal.shopifyFulfillmentOrder.findOne("760001");
      expect(fulfillmentOrder).toMatchObject({
        status: "OPEN",
        orderId: "440002",
        shopId: SHOP_ID,
      });
      const lineItem =
        await api.internal.shopifyFulfillmentOrderLineItem.findOne("790001");
      expect(lineItem).toMatchObject({
        fulfillmentOrderId: "760001",
        orderLineItemId: "330010",
        variantId: "661001",
        quantity: 2,
        weight: { unit: "POUNDS", value: 210 },
      });
      const destination =
        await api.internal.shopifyFulfillmentOrderDestination.findOne("770001");
      expect(destination).toMatchObject({ city: "Ottawa", zip: "K1A 0B1" });
    });
  });
});

describe("app/uninstalled", () => {
  it("forgets the shop's token and marks the shop uninstalled", async () => {
    const shopDomain = "leaving.myshopify.com";
    await ensureShop("7701", shopDomain);
    // Shopify revoked the token with the uninstall.
    answerAdminApi(() => new Response("Unauthorized", { status: 401 }));
    const result = await handle(
      "app/uninstalled",
      { id: 7701, myshopify_domain: shopDomain },
      { shopDomain }
    );
    expect(result.status).toBe("processed");
    expect(
      await findCredentialsByDomain(database, env.SHOPIFY_API_KEY, shopDomain)
    ).toBeUndefined();
    await withApi(async (api) => {
      const shop = await api.internal.shopifyShop.findOne("7701");
      expect(shop.state).toEqual({ created: "uninstalled" });
    });
  });

  it("changes nothing while Shopify still accepts the shop's token", async () => {
    const shopDomain = "staying.myshopify.com";
    await ensureShop("7702", shopDomain);
    answerAdminApi(() =>
      Response.json({ data: { shop: { id: "gid://shopify/Shop/7702" } } })
    );
    const result = await handle(
      "app/uninstalled",
      { id: 7702, myshopify_domain: shopDomain },
      { shopDomain }
    );
    expect(result.status).toBe("skipped");
    expect(
      await findCredentialsByDomain(database, env.SHOPIFY_API_KEY, shopDomain)
    ).toBeDefined();
    await withApi(async (api) => {
      const shop = await api.internal.shopifyShop.findOne("7702");
      expect(shop.state).toEqual({ created: "installed" });
    });
  });
});

describe("compliance topics", () => {
  it("records the request", async () => {
    await ensureShop();
    const result = await handle("customers/redact", {
      shop_id: Number(SHOP_ID),
      shop_domain: SHOP_DOMAIN,
      customer: { id: 880001 },
    });
    expect(result.records[0]).toMatchObject({
      model: "shopifyGdprRequest",
      action: "create",
    });
    await withApi(async (api) => {
      const request = await api.internal.shopifyGdprRequest.findOne(
        result.records[0]!.id
      );
      expect(request).toMatchObject({
        topic: "customers/redact",
        shopId: SHOP_ID,
      });
    });
  });
});

describe("what only the Admin API has", () => {
  const connection = <Node>(nodes: Node[]) => ({
    nodes,
    pageInfo: { hasNextPage: false, endCursor: null },
  });

  const image = (id: number) => ({
    __typename: "MediaImage",
    id: `gid://shopify/MediaImage/${id}`,
    alt: `Image ${id}`,
    mediaContentType: "IMAGE",
    status: "READY",
    fileStatus: "READY",
    createdAt: "2026-11-01T10:00:00Z",
    updatedAt: "2026-11-02T10:00:00Z",
    mimeType: "image/jpeg",
  });

  /** Answers the queries by their operation name; REST lists from `rest`. */
  const answerQueries = (
    answers: Record<string, () => unknown>,
    rest?: (path: string) => unknown
  ) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (!url.pathname.endsWith("/graphql.json")) {
        return Response.json(rest?.(url.pathname) ?? {});
      }
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      const operation = Object.keys(answers).find((name) =>
        query.includes(name)
      );
      return Response.json({ data: operation ? answers[operation]!() : {} });
    });

  const productPayload = (variants: Record<string, unknown>[]) => ({
    id: 670001,
    title: "Trestle Table",
    status: "active",
    updated_at: "2026-11-02T10:00:00-05:00",
    variants,
  });

  it("writes a product's media, its variants' media and the variant fields", async () => {
    await ensureShop();
    let mediaIds = [680001, 680002];
    answerQueries({
      ProductMedia: () => ({
        product: {
          featuredMedia: { id: "gid://shopify/MediaImage/680002" },
          media: connection(mediaIds.map(image)),
        },
      }),
      ProductVariantDetails: () => ({
        product: {
          variants: connection([
            {
              id: "gid://shopify/ProductVariant/671001",
              availableForSale: true,
              selectedOptions: [{ name: "Wood", value: "Oak" }],
              media: connection([{ id: "gid://shopify/MediaImage/680001" }]),
            },
          ]),
        },
      }),
    });
    const payload = productPayload([{ id: 671001, product_id: 670001 }]);

    await handle("products/update", payload);

    const productMediaOf = () =>
      withApi<Record<string, unknown>[]>((api) =>
        api.internal.shopifyProductMedia.findMany({
          filter: { productId: { equals: "670001" } },
          sort: { position: "Ascending" },
        })
      );
    await withApi(async (api) => {
      const file = await api.internal.shopifyFile.findOne("680001");
      expect(file).toMatchObject({
        alt: "Image 680001",
        type: "MediaImage",
        mimetype: "image/jpeg",
        shopId: SHOP_ID,
      });
      const variant =
        await api.internal.shopifyProductVariant.findOne("671001");
      expect(variant).toMatchObject({
        availableForSale: true,
        selectedOptions: [{ name: "Wood", value: "Oak" }],
      });
      const variantMedia =
        await api.internal.shopifyProductVariantMedia.findMany({
          filter: { productVariantId: { equals: "671001" } },
        });
      expect(variantMedia).toHaveLength(1);
      expect(variantMedia[0].fileId).toBe("680001");
    });
    const written = await productMediaOf();
    expect(
      written.map((media) => [
        media.fileId,
        media.position,
        media.featuredMediaForProductId,
      ])
    ).toEqual([
      ["680001", 1, null],
      ["680002", 2, "670001"],
    ]);

    // A media file removed from the product: its link goes, the other stays
    // the same record.
    mediaIds = [680002];
    await handle("products/update", payload);

    const afterRemoval = await productMediaOf();
    expect(afterRemoval).toHaveLength(1);
    expect(afterRemoval[0]).toMatchObject({
      id: written[1]!.id,
      fileId: "680002",
      position: 1,
    });
  });

  it("reads all variants of a product whose payload is cut off at 100", async () => {
    await ensureShop();
    const variantIds = Array.from(
      { length: 130 },
      (_unused, index) => 672000 + index
    );
    const restPaths: string[] = [];
    answerQueries(
      {
        ProductMedia: () => ({
          product: { featuredMedia: null, media: connection([]) },
        }),
        ProductVariantDetails: () => ({
          product: { variants: connection([]) },
        }),
      },
      (path) => {
        restPaths.push(path);
        return {
          variants: variantIds.map((id) => ({ id, product_id: 670001 })),
        };
      }
    );
    // A variant stored earlier that Shopify no longer has.
    await withApi((api) =>
      api.internal.shopifyProductVariant.upsert({
        id: "679999",
        productId: "670001",
        shopId: SHOP_ID,
      })
    );

    await handle(
      "products/update",
      productPayload(
        variantIds.slice(0, 100).map((id) => ({ id, product_id: 670001 }))
      )
    );

    expect(restPaths).toEqual([
      "/admin/api/2026-10/products/670001/variants.json",
    ]);
    await withApi(async (api) => {
      expect(
        await api.internal.shopifyProductVariant.maybeFindOne("672129")
      ).not.toBeNull();
      // The list was read in full, so a stored variant missing from it goes.
      expect(
        await api.internal.shopifyProductVariant.maybeFindOne("679999")
      ).toBeNull();
    });
  });

  it("writes which products a collection holds, and its image", async () => {
    await ensureShop();
    let productIds = [690001, 690002];
    answerQueries({
      CollectionImageAndProducts: () => ({
        collection: {
          image: {
            id: "gid://shopify/CollectionImage/1",
            url: "https://cdn.example/collection.jpg",
            width: 10,
            height: 10,
            altText: "Beds",
          },
          products: connection(
            productIds.map((id) => ({ id: `gid://shopify/Product/${id}` }))
          ),
        },
      }),
    });
    const payload = {
      id: 695001,
      title: "Beds",
      handle: "beds",
      updated_at: "2026-11-02T10:00:00-05:00",
      // The REST shape of the image, which is not the stored one.
      image: { src: "https://cdn.example/collection.jpg" },
    };

    await handle("collections/update", payload);
    productIds = [690002, 690003];
    await handle("collections/update", payload);

    await withApi(async (api) => {
      const collection = await api.internal.shopifyCollection.findOne("695001");
      expect(collection.image).toMatchObject({ altText: "Beds" });
      const memberships = await api.internal.shopifyCollectionProduct.findMany({
        filter: { collectionId: { equals: "695001" } },
      });
      expect(
        memberships
          .map((membership: Record<string, unknown>) => membership.productId)
          .sort()
      ).toEqual(["690002", "690003"]);
    });
  });

  it("reads the order's fulfillment orders when a fulfillment changes", async () => {
    await ensureShop();
    answerQueries({
      FulfillmentDisplayStatus: () => ({
        fulfillment: { displayStatus: "FULFILLED" },
      }),
      FulfillmentOrdersOfOrder: () => ({
        order: {
          fulfillmentOrders: {
            nodes: [{ id: "gid://shopify/FulfillmentOrder/560001" }],
          },
        },
      }),
      FulfillmentOrderForMirror: () => ({
        fulfillmentOrder: {
          id: "gid://shopify/FulfillmentOrder/560001",
          status: "CLOSED",
          order: { id: "gid://shopify/Order/440009" },
          destination: null,
          deliveryMethod: null,
          fulfillmentHolds: [],
          merchantRequests: connection([]),
          lineItems: connection([]),
        },
      }),
    });

    const result = await handle("fulfillments/create", {
      id: 550009,
      order_id: 440009,
      status: "success",
      updated_at: "2026-11-02T10:00:00-05:00",
      line_items: [],
    });

    expect(result.records.map((record) => record.model)).toContain(
      "shopifyFulfillmentOrder"
    );
    await withApi(async (api) => {
      const fulfillmentOrder =
        await api.internal.shopifyFulfillmentOrder.findOne("560001");
      expect(fulfillmentOrder).toMatchObject({
        status: "CLOSED",
        orderId: "440009",
      });
    });
  });
});

describe("the trace of a delivery", () => {
  it("is one id on the delivery, its job, the actions and the jobs they queue", async () => {
    await ensureShop();
    const lines: Record<string, unknown>[] = [];
    const collect = (line: unknown) => {
      try {
        lines.push(JSON.parse(String(line)));
      } catch {
        // Not one of the logger's lines.
      }
    };
    vi.spyOn(console, "info").mockImplementation(collect);
    vi.spyOn(console, "error").mockImplementation(collect);

    const { response, webhookId } = await deliver(
      "customers/create",
      customerPayload({ id: 880020 })
    );

    const traceId = response.headers.get("x-trace-id");
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    const [event] = await database
      .select()
      .from(shopifyWebhookEvents)
      .where(eq(shopifyWebhookEvents.id, webhookId));
    expect(event!.traceId).toBe(traceId);
    const [job] = await database
      .select()
      .from(jobs)
      .where(eq(jobs.traceId, traceId!));
    expect(job).toMatchObject({
      action: WEBHOOK_JOB_ACTION,
      parentJobId: null,
    });

    // The queue hands the message to the consumer, which runs the job.
    const outcome = await processJob(env, {
      jobId: job!.id,
      environment: job!.environment,
      action: job!.action,
      params: JSON.parse(job!.params),
      traceId: job!.traceId!,
    });
    expect(outcome.ok).toBe(true);

    const ofTrace = lines.filter((line) => line.traceId === traceId);
    expect(ofTrace).toContainEqual(
      expect.objectContaining({
        event: "action",
        action: expect.stringMatching(/^shopifyCustomer\.(create|update)$/),
        trigger: "shopify_webhook",
        recordId: "880020",
        outcome: "succeeded",
        origin: "job",
        jobId: job!.id,
      })
    );
    expect(ofTrace).toContainEqual(
      expect.objectContaining({
        event: "job",
        job: WEBHOOK_JOB_ACTION,
        outcome: "succeeded",
      })
    );
    expect(ofTrace).toContainEqual(
      expect.objectContaining({
        event: "request",
        origin: "webhook",
        topic: "customers/create",
        webhookId,
      })
    );
  });

  it("passes to a job that a job queues, with the queuing job as parent", async () => {
    const { enqueueJob } = await import("../../../jobs/enqueue");
    const { registerJobHandler } = await import("../../../jobs/handlers");
    registerJobHandler("test:queue-another", async (jobEnv) =>
      enqueueJob(jobEnv, "local", "ping")
    );
    const first = await enqueueJob(env, "local", "test:queue-another");
    const [firstJob] = await database
      .select()
      .from(jobs)
      .where(eq(jobs.id, first.jobId));

    const outcome = await processJob(env, {
      jobId: firstJob!.id,
      environment: "local",
      action: firstJob!.action,
      params: {},
      traceId: firstJob!.traceId!,
    });

    const queuedId = (outcome as { result: { jobId: string } }).result.jobId;
    const [queued] = await database
      .select()
      .from(jobs)
      .where(eq(jobs.id, queuedId));
    expect(queued).toMatchObject({
      traceId: firstJob!.traceId,
      parentJobId: firstJob!.id,
    });
  });
});
