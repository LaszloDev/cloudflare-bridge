// The sync from Shopify: a chain of jobs that reads what changed and writes
// it the way a webhook delivery is written.

import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openDatabase } from "../../../db/client";
import { jobs, shopifySync as shopifySyncTable } from "bridge-app/db/schema";
import type { ActionRegistry } from "../../../runtime/actions";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../../runtime/runtime";
import { runInScope } from "../../../runtime/scope";
import { ShopifyGraphqlError } from "../adminClient";
import { deleteCredentials, saveOfflineToken } from "../credentials";
import { ACTIONS_PER_INVOCATION } from "../webhooks/applyRecords";
import {
  MAXIMUM_CREATE_ATTEMPTS,
  processSyncJob,
  READ_RETRY_DELAY_SECONDS,
  reconcileAllShops,
  reconciliationSinceOf,
  requestSync,
  resumeStalledSyncs,
  SYNC_JOB_ACTION,
  type SyncJobOptions,
  type SyncRequest,
  type SyncSummary,
} from "./runSync";

const database = openDatabase(env);

const SHOP_DOMAIN = "sync.myshopify.com";
const SHOP_ID = "7800";

// Stored records are read through the loosely typed api of a scope.
/* eslint-disable @typescript-eslint/no-explicit-any */
const inScope = async (
  callback: (scope: any) => Promise<any>
): Promise<any> => {
  const scope = createScope(createRuntime(env, { registry: actionRegistry }));
  return runInScope(scope, () => callback(scope));
};
/* eslint-enable @typescript-eslint/no-explicit-any */

const ensureShop = async () => {
  await inScope((scope) =>
    scope.api.internal.shopifyShop.upsert({
      id: SHOP_ID,
      myshopifyDomain: SHOP_DOMAIN,
      state: { created: "installed" },
    })
  );
  await saveOfflineToken(
    database,
    env.SHOPIFY_API_KEY,
    { shopDomain: SHOP_DOMAIN, shopId: SHOP_ID },
    {
      accessToken: "shpua_test",
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: "shprt_test",
      refreshTokenExpiresAt: Date.now() + 86_400_000,
      scope: "read_orders",
    }
  );
};

const customer = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  email: `buyer-${id}@example.com`,
  first_name: "Ada",
  state: "enabled",
  created_at: "2026-11-01T10:00:00-05:00",
  updated_at: "2026-11-02T10:00:00-05:00",
  addresses: [],
  ...overrides,
});

type RestRequest = { path: string; query: URLSearchParams };

/**
 * Answers the Admin API: REST lists from `rest`, and for GraphQL the
 * customer's order summary and whatever `graphql` returns for the query.
 */
const answerAdminApi = (answers: {
  rest: (request: RestRequest) => { body: unknown; nextPageInfo?: string };
  graphql?: (query: string, variables: Record<string, unknown>) => unknown;
}) => {
  const restRequests: RestRequest[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? String(input)
        : (input as Request).url
    );
    if (!url.pathname.endsWith("/graphql.json")) {
      const request = {
        path: url.pathname.replace(/^\/admin\/api\/[^/]+\//, ""),
        query: url.searchParams,
      };
      restRequests.push(request);
      const answer = answers.rest(request);
      return Response.json(answer.body, {
        headers: answer.nextPageInfo
          ? {
              Link: `<https://${SHOP_DOMAIN}/admin/api/2026-10/${request.path}?limit=1&page_info=${answer.nextPageInfo}>; rel="next"`,
            }
          : {},
      });
    }
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    if (query.includes("CustomerOrderSummary")) {
      return Response.json({
        data: { customer: { numberOfOrders: "2", lastOrder: null } },
      });
    }
    return Response.json({ data: answers.graphql?.(query, variables) ?? {} });
  });
  return restRequests;
};

const queuedSyncJobs = () =>
  database
    .select()
    .from(jobs)
    .where(and(eq(jobs.action, SYNC_JOB_ACTION), eq(jobs.status, "queued")));

/**
 * Run the sync's queued jobs until none is left, or `maximumJobs` ran;
 * returns how many ran. A job runs at once, whatever delay it was queued
 * with.
 */
const runSyncJobs = async (
  options: SyncJobOptions = {},
  maximumJobs = Number.POSITIVE_INFINITY
): Promise<number> => {
  let jobsRun = 0;
  for (;;) {
    const queued = await queuedSyncJobs();
    if (queued.length === 0) return jobsRun;
    for (const job of queued) {
      if (jobsRun >= maximumJobs) return jobsRun;
      await database
        .update(jobs)
        .set({ status: "succeeded" })
        .where(eq(jobs.id, job.id));
      await processSyncJob(env, JSON.parse(job.params ?? "{}"), options);
      jobsRun += 1;
    }
  }
};

/** Forget the queued jobs, as a queue that lost them. */
const dropQueuedSyncJobs = async () => {
  await database
    .update(jobs)
    .set({ status: "succeeded" })
    .where(and(eq(jobs.action, SYNC_JOB_ACTION), eq(jobs.status, "queued")));
};

const findSync = (syncId: unknown) =>
  inScope((scope) => scope.api.internal.shopifySync.findOne(syncId));

const sync = async (
  request: Omit<SyncRequest, "shopId">,
  options: SyncJobOptions = {}
) => {
  const started = await inScope((scope) =>
    requestSync(scope, { shopId: SHOP_ID, ...request })
  );
  const jobsRun = await runSyncJobs(options);
  const record = await findSync(started.id);
  return { record, summary: record.summary as SyncSummary, jobsRun };
};

type RestAnswer = { body: unknown; nextPageInfo?: string };

/**
 * A Shopify client that answers from the test, without the waits the real
 * client makes between its own tries. `graphql` answers the customer's order
 * summary unless the test answers it.
 */
const clientAnswering = (answers: {
  restGet: (path: string, query: Record<string, string>) => RestAnswer;
  graphql?: (query: string) => unknown;
}): SyncJobOptions["shopifyClientFactory"] => {
  return () => ({
    graphql: async <Data>(query: string) =>
      (answers.graphql?.(query) ?? {
        customer: { numberOfOrders: "2", lastOrder: null },
      }) as Data,
    restGet: async <Body>(path: string, query?: Record<string, string>) => {
      const answer = answers.restGet(path, query ?? {});
      return { body: answer.body as Body, nextPageInfo: answer.nextPageInfo };
    },
  });
};

/** What the Admin client throws when Shopify answers with this status. */
const refusal = (status: number) =>
  new ShopifyGraphqlError(
    `Shopify Admin API answered HTTP ${status} for customers.json`,
    "",
    status
  );

/**
 * The app's actions, with a `shopifyCustomer.create` whose `onSuccess` is the
 * test's.
 */
const registryWithCustomerCreate = (
  onSuccess: () => Promise<void>
): ActionRegistry => ({
  ...actionRegistry,
  modelActions: {
    ...actionRegistry.modelActions,
    shopifyCustomer: {
      ...actionRegistry.modelActions.shopifyCustomer,
      create: async () => ({
        options: { actionType: "create" as const },
        onSuccess,
      }),
    },
  },
});

const findCustomer = (id: number) =>
  inScope((scope) => scope.api.internal.shopifyCustomer.maybeFindOne(id));

beforeEach(async () => {
  await ensureShop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a sync from Shopify", () => {
  it("reads every page of a model and writes its records", async () => {
    const restRequests = answerAdminApi({
      rest: ({ query }) =>
        query.get("page_info") === "second"
          ? { body: { customers: [customer(910002)] } }
          : { body: { customers: [customer(910001)] }, nextPageInfo: "second" },
    });

    const { record, summary } = await sync({
      models: ["shopifyCustomer"],
      syncSince: new Date("2026-11-01T00:00:00Z"),
    });

    expect(record.state).toEqual({ created: "completed" });
    expect(summary.failureCount).toBe(0);
    expect(summary.models.shopifyCustomer!.actions).toEqual({
      "shopifyCustomer create": 2,
    });
    expect((await findCustomer(910001))?.numberOfOrders).toBe(2);
    expect((await findCustomer(910002))?.email).toBe(
      "buyer-910002@example.com"
    );
    // The first request carries the time filter; a request with a cursor may
    // carry nothing but the cursor and the page size.
    expect(restRequests[0]!.query.get("updated_at_min")).toBe(
      "2026-11-01T00:00:00.000Z"
    );
    expect([...restRequests[1]!.query.keys()].sort()).toEqual([
      "limit",
      "page_info",
    ]);
  });

  it("leaves a record alone whose values all equal the stored ones", async () => {
    answerAdminApi({
      rest: () => ({ body: { customers: [customer(910003)] } }),
    });
    await sync({ models: ["shopifyCustomer"] });
    const stored = await findCustomer(910003);

    const { summary } = await sync({ models: ["shopifyCustomer"] });

    expect(summary.models.shopifyCustomer!.actions).toEqual({
      "shopifyCustomer unchanged": 1,
    });
    expect((await findCustomer(910003))?.updatedAt).toEqual(stored?.updatedAt);
  });

  it("as a dry run writes nothing and counts the fields that differ", async () => {
    answerAdminApi({
      rest: () => ({ body: { customers: [customer(910004)] } }),
    });
    await sync({ models: ["shopifyCustomer"] });
    answerAdminApi({
      rest: () => ({
        body: {
          customers: [
            customer(910004, {
              first_name: "Grace",
              updated_at: "2026-11-03T10:00:00-05:00",
            }),
            customer(910005),
          ],
        },
      }),
    });

    const { record, summary } = await sync({
      models: ["shopifyCustomer"],
      dryRun: true,
    });

    expect(record.state).toEqual({ created: "completed" });
    expect(summary.dryRun).toBe(true);
    expect(summary.models.shopifyCustomer).toEqual({
      actions: { "shopifyCustomer update": 1, "shopifyCustomer create": 1 },
      differences: {
        "shopifyCustomer.firstName": 1,
        "shopifyCustomer.shopifyUpdatedAt": 1,
      },
    });
    expect((await findCustomer(910004))?.firstName).toBe("Ada");
    expect(await findCustomer(910005)).toBeNull();
  });

  it("goes on after a record that cannot be written, and reports it", async () => {
    answerAdminApi({
      rest: () => ({
        body: {
          customers: [
            // A value the column cannot hold.
            customer(910006, { first_name: { not: "a text" } }),
            customer(910007),
          ],
        },
      }),
    });

    const { record, summary } = await sync({ models: ["shopifyCustomer"] });

    expect(record.state).toEqual({ created: "completed" });
    expect(await findCustomer(910007)).not.toBeNull();
    expect(summary.failureCount).toBe(1);
    expect(summary.failures[0]).toMatchObject({
      model: "shopifyCustomer",
      id: "910006",
    });
  });

  it("does a job's work once when the queue delivers the job twice", async () => {
    answerAdminApi({
      rest: () => ({ body: { customers: [customer(910008)] } }),
    });
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    const firstJob = { syncId: String(started.id), modelIndex: 0, step: 0 };

    expect(await processSyncJob(env, firstJob)).toEqual({ status: "running" });
    expect(await processSyncJob(env, firstJob)).toEqual({
      status: "duplicate",
    });

    const queued = await database
      .select()
      .from(jobs)
      .where(and(eq(jobs.action, SYNC_JOB_ACTION), eq(jobs.status, "queued")));
    const ofThisSync = queued.filter(
      (job) => JSON.parse(job.params ?? "{}").syncId === String(started.id)
    );
    // The first job of the chain, and the one next job it queued.
    expect(ofThisSync).toHaveLength(2);
    await runSyncJobs();
  });

  it("is marked errored when Shopify refuses the list", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("Not Found", { status: 404 })
    );

    const { record } = await sync({ models: ["shopifyCustomer"] });

    expect(record.state).toEqual({ created: "errored" });
    expect(record.errorMessage).toContain("shopifyCustomer");
  });

  it("continues in a new job when one invocation may not write more", async () => {
    const productCount = ACTIONS_PER_INVOCATION + 20;
    answerAdminApi({
      rest: ({ path }) =>
        path === "custom_collections.json"
          ? {
              body: {
                custom_collections: [
                  {
                    id: 920001,
                    title: "Everything",
                    handle: "everything",
                    updated_at: "2026-11-02T10:00:00-05:00",
                  },
                ],
              },
            }
          : { body: { smart_collections: [] } },
      graphql: () => ({
        collection: {
          image: null,
          products: {
            nodes: Array.from({ length: productCount }, (_unused, index) => ({
              id: `gid://shopify/Product/${930000 + index}`,
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    });

    const { record, summary, jobsRun } = await sync({
      models: ["shopifyCollection"],
    });

    expect(record.state).toEqual({ created: "completed" });
    expect(summary.failureCount).toBe(0);
    const memberships = await inScope((scope) =>
      scope.api.internal.shopifyCollectionProduct.findMany({
        filter: { collectionId: { equals: "920001" } },
        first: 250,
      })
    );
    expect(memberships).toHaveLength(productCount);
    // Custom collections (two jobs: the page was continued once), smart
    // collections, and the job that finds no model left.
    expect(jobsRun).toBe(4);
  });
});

describe("a read Shopify does not answer", () => {
  it("is read again by a later job, after a delay, and the sync completes", async () => {
    let reads = 0;
    const shopifyClientFactory = clientAnswering({
      restGet: () => {
        reads += 1;
        if (reads <= 2) throw refusal(503);
        return { body: { customers: [customer(911001)] } };
      },
    });
    const startedAt = Date.now();

    const { record, summary, jobsRun } = await sync(
      { models: ["shopifyCustomer"] },
      { shopifyClientFactory }
    );

    expect(record.state).toEqual({ created: "completed" });
    expect(summary.retries).toBe(2);
    expect(summary.failureCount).toBe(0);
    expect(await findCustomer(911001)).not.toBeNull();
    // Two failed reads, the read that passed, and the job that completes.
    expect(jobsRun).toBe(4);
    const jobsOfSync = (await database.select().from(jobs)).filter(
      (job) => JSON.parse(job.params ?? "{}").syncId === String(record.id)
    );
    const delaysInSeconds = jobsOfSync
      .filter((job) => job.scheduledFor !== null)
      .map((job) =>
        Math.round((job.scheduledFor!.getTime() - startedAt) / 10_000)
      )
      .sort((left, right) => left - right);
    expect(delaysInSeconds).toEqual([
      READ_RETRY_DELAY_SECONDS[0] / 10,
      READ_RETRY_DELAY_SECONDS[1] / 10,
    ]);
  });

  it("ends the sync as errored when it was read again as often as it may", async () => {
    let reads = 0;
    const shopifyClientFactory = clientAnswering({
      restGet: () => {
        reads += 1;
        throw refusal(503);
      },
    });

    const { record, summary } = await sync(
      { models: ["shopifyCustomer"] },
      { shopifyClientFactory }
    );

    expect(record.state).toEqual({ created: "errored" });
    expect(reads).toBe(READ_RETRY_DELAY_SECONDS.length + 1);
    expect(summary.retries).toBe(READ_RETRY_DELAY_SECONDS.length);
    expect(record.errorMessage).toContain("shopifyCustomer");
    expect(record.errorMessage).toContain("HTTP 503");
    expect(record.errorMessage).toContain(
      `read again ${READ_RETRY_DELAY_SECONDS.length} times`
    );
  });

  it("ends the sync at once when Shopify refuses for good", async () => {
    let reads = 0;
    const shopifyClientFactory = clientAnswering({
      restGet: () => {
        reads += 1;
        throw refusal(403);
      },
    });

    const { record, summary, jobsRun } = await sync(
      { models: ["shopifyCustomer"] },
      { shopifyClientFactory }
    );

    expect(record.state).toEqual({ created: "errored" });
    expect(reads).toBe(1);
    expect(jobsRun).toBe(1);
    expect(summary.retries).toBe(0);
    expect(record.errorMessage).toContain("HTTP 403");
    expect(record.errorMessage).toContain("scope");
  });

  it("is queued again once by a job delivered twice, and not for an aborted sync", async () => {
    let reads = 0;
    const shopifyClientFactory = clientAnswering({
      restGet: () => {
        reads += 1;
        throw refusal(503);
      },
    });
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    await dropQueuedSyncJobs();
    const firstJob = { syncId: String(started.id), modelIndex: 0, step: 0 };

    expect(
      await processSyncJob(env, firstJob, { shopifyClientFactory })
    ).toEqual({ status: "retrying" });
    expect(
      await processSyncJob(env, firstJob, { shopifyClientFactory })
    ).toEqual({ status: "duplicate" });
    const queued = await queuedSyncJobs();
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0]!.params ?? "{}")).toMatchObject({
      step: 1,
      readAttempts: 1,
    });

    await inScope((scope) =>
      scope.api.shopifySync.abort(String(started.id), {})
    );
    await runSyncJobs({ shopifyClientFactory });

    expect(reads).toBe(1);
    const record = await findSync(started.id);
    expect(record.state).toEqual({ created: "errored" });
    expect((record.summary as SyncSummary).retries).toBe(1);
  });

  it("reads an entry again whose own read was not answered", async () => {
    let summaryReads = 0;
    const shopifyClientFactory = clientAnswering({
      restGet: () => ({
        body: { customers: [customer(911002), customer(911003)] },
      }),
      graphql: () => {
        summaryReads += 1;
        // The order summary of the second customer, the first time.
        if (summaryReads === 2) throw refusal(503);
        return { customer: { numberOfOrders: "4", lastOrder: null } };
      },
    });

    const { record, summary } = await sync(
      { models: ["shopifyCustomer"] },
      { shopifyClientFactory }
    );

    expect(record.state).toEqual({ created: "completed" });
    expect(summary.retries).toBe(1);
    expect(summary.failureCount).toBe(0);
    expect(summary.models.shopifyCustomer!.actions).toEqual({
      "shopifyCustomer create": 2,
    });
    expect((await findCustomer(911003))?.numberOfOrders).toBe(4);
  });
});

describe("a create action that fails after storing its record", () => {
  it("is noted on the sync and runs again before the sync completes", async () => {
    let onSuccessCalls = 0;
    const options: SyncJobOptions = {
      registry: registryWithCustomerCreate(async () => {
        onSuccessCalls += 1;
        if (onSuccessCalls === 1) throw new Error("queue unavailable");
      }),
      shopifyClientFactory: clientAnswering({
        restGet: () => ({
          body: {
            customers: [
              customer(912001, {
                addresses: [
                  { id: 912901, customer_id: 912001, city: "Ottawa" },
                ],
              }),
            ],
          },
        }),
      }),
    };
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );

    // The page: the create fails, and what the customer owns is written.
    await runSyncJobs(options, 1);
    const afterPage = (await findSync(started.id)).summary as SyncSummary;
    expect(afterPage.pendingCreates).toEqual([
      {
        model: "shopifyCustomer",
        id: "912001",
        attempts: 1,
        message: "queue unavailable",
      },
    ]);
    expect(afterPage.failureCount).toBe(0);
    expect(
      await inScope((scope) =>
        scope.api.internal.shopifyCustomerAddress.maybeFindOne(912901)
      )
    ).not.toBeNull();

    await runSyncJobs(options);

    const record = await findSync(started.id);
    const summary = record.summary as SyncSummary;
    expect(record.state).toEqual({ created: "completed" });
    expect(onSuccessCalls).toBe(2);
    expect(summary.pendingCreates).toEqual([]);
    expect(summary.failureCount).toBe(0);
    expect(summary.models.shopifyCustomer!.actions).toMatchObject({
      "shopifyCustomer create": 1,
    });
  });

  it("runs again in the shop's next sync when its own sync did not complete", async () => {
    let onSuccessCalls = 0;
    const registry = registryWithCustomerCreate(async () => {
      onSuccessCalls += 1;
      if (onSuccessCalls === 1) throw new Error("queue unavailable");
    });

    // The second page is refused: the sync ends before the create ran again.
    const first = await sync(
      { models: ["shopifyCustomer"] },
      {
        registry,
        shopifyClientFactory: clientAnswering({
          restGet: (_path, query) => {
            if (query.page_info === "second") throw refusal(404);
            return {
              body: { customers: [customer(912002)] },
              nextPageInfo: "second",
            };
          },
        }),
      }
    );
    expect(first.record.state).toEqual({ created: "errored" });
    expect(first.summary.pendingCreates).toMatchObject([
      { model: "shopifyCustomer", id: "912002", attempts: 1 },
    ]);
    expect(onSuccessCalls).toBe(1);

    // The next sync does not read the customer; it runs the create anyway.
    const second = await sync(
      { models: ["shopifyCustomer"] },
      {
        registry,
        shopifyClientFactory: clientAnswering({
          restGet: () => ({ body: { customers: [] } }),
        }),
      }
    );

    expect(second.record.state).toEqual({ created: "completed" });
    expect(onSuccessCalls).toBe(2);
    expect(second.summary.pendingCreates).toEqual([]);
    expect(second.summary.failureCount).toBe(0);
    const firstAfterwards = await findSync(first.record.id);
    expect((firstAfterwards.summary as SyncSummary).pendingCreates).toEqual([]);
  });

  it("counts as a failure when it ran as often as it may", async () => {
    let onSuccessCalls = 0;

    const { record, summary } = await sync(
      { models: ["shopifyCustomer"] },
      {
        registry: registryWithCustomerCreate(async () => {
          onSuccessCalls += 1;
          throw new Error("queue unavailable");
        }),
        shopifyClientFactory: clientAnswering({
          restGet: () => ({ body: { customers: [customer(912003)] } }),
        }),
      }
    );

    expect(record.state).toEqual({ created: "completed" });
    expect(onSuccessCalls).toBe(MAXIMUM_CREATE_ATTEMPTS);
    expect(summary.pendingCreates).toEqual([]);
    expect(summary.failureCount).toBe(1);
    expect(summary.failures[0]).toMatchObject({
      model: "shopifyCustomer",
      id: "912003",
    });
    expect(summary.failures[0]!.message).toContain(
      `failed ${MAXIMUM_CREATE_ATTEMPTS} times`
    );
    expect(summary.failures[0]!.message).toContain("queue unavailable");
  });
});

describe("two deliveries of one sync job", () => {
  const otherCreate = {
    model: "shopifyCustomer",
    id: "914999",
    attempts: 1,
    message: "noted by the other delivery",
  };
  /** Start a sync whose customer create does `meanwhile`, then fails. */
  const runFirstJob = async (
    customerId: number,
    meanwhile: (syncId: string) => Promise<void>
  ) => {
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    const syncId = String(started.id);
    await dropQueuedSyncJobs();
    const status = await processSyncJob(
      env,
      { syncId, modelIndex: 0, step: 0 },
      {
        registry: registryWithCustomerCreate(async () => {
          await meanwhile(syncId);
          throw new Error("queue unavailable");
        }),
        shopifyClientFactory: clientAnswering({
          restGet: () => ({ body: { customers: [customer(customerId)] } }),
        }),
      }
    );
    const queued = await queuedSyncJobs();
    await dropQueuedSyncJobs();
    const record = await findSync(syncId);
    return { status, queued, summary: record.summary as SyncSummary };
  };

  it("does not let the one the sync moved past overwrite the pending creates", async () => {
    // While this delivery runs its create, the other one moves the sync on.
    const { queued, summary } = await runFirstJob(914001, async (syncId) => {
      await database
        .update(shopifySyncTable)
        .set({
          summary: {
            step: 1,
            dryRun: false,
            models: {},
            failures: [],
            failureCount: 0,
            pendingCreates: [otherCreate],
          },
        })
        .where(eq(shopifySyncTable.id, syncId));
    });

    expect(summary.step).toBe(1);
    expect(summary.pendingCreates).toEqual([otherCreate]);
    expect(queued).toHaveLength(0);
  });

  it("keeps the pending creates both noted at the same step", async () => {
    const { queued, summary } = await runFirstJob(914002, async (syncId) => {
      await database
        .update(shopifySyncTable)
        .set({
          summary: {
            step: 0,
            dryRun: false,
            models: {},
            failures: [],
            failureCount: 0,
            pendingCreates: [otherCreate],
          },
        })
        .where(eq(shopifySyncTable.id, syncId));
    });

    expect(summary.step).toBe(1);
    expect(summary.pendingCreates).toMatchObject([
      { model: "shopifyCustomer", id: "914002", attempts: 1 },
      otherCreate,
    ]);
    expect(queued).toHaveLength(1);
  });
});

describe("a sync whose last action fails", () => {
  /** The app's actions, with a `shopifySync.complete` that fails once. */
  const registryFailingComplete = (): ActionRegistry => {
    let completeCalls = 0;
    return {
      ...actionRegistry,
      modelActions: {
        ...actionRegistry.modelActions,
        shopifySync: {
          ...actionRegistry.modelActions.shopifySync,
          complete: async () => {
            const completeAction =
              await actionRegistry.modelActions.shopifySync!.complete!();
            return {
              ...completeAction,
              run: async (context) => {
                completeCalls += 1;
                if (completeCalls === 1) throw new Error("database busy");
                await completeAction.run?.(context);
              },
            };
          },
        },
      },
    };
  };

  /** A sync with nothing to read, up to the job that completes it. */
  const syncUpToItsLastJob = async (options: SyncJobOptions) => {
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    const syncId = String(started.id);
    await runSyncJobs(options, 1);
    const [lastJob] = await queuedSyncJobs();
    await dropQueuedSyncJobs();
    const lastJobParams = JSON.parse(lastJob!.params ?? "{}");
    await expect(processSyncJob(env, lastJobParams, options)).rejects.toThrow(
      "database busy"
    );
    const record = await findSync(syncId);
    expect(record.state).toEqual({ created: "running" });
    expect((record.summary as SyncSummary).finish).toMatchObject({
      action: "complete",
    });
    return { syncId, lastJobParams };
  };

  const emptyList = clientAnswering({
    restGet: () => ({ body: { customers: [] } }),
  });

  it("is completed by the queue's retry of the job", async () => {
    const options: SyncJobOptions = {
      registry: registryFailingComplete(),
      shopifyClientFactory: emptyList,
    };
    const { syncId, lastJobParams } = await syncUpToItsLastJob(options);

    expect(await processSyncJob(env, lastJobParams, options)).toEqual({
      status: "completed",
    });

    expect((await findSync(syncId)).state).toEqual({ created: "completed" });
  });

  it("is completed, not errored, when it is found stalled", async () => {
    const { syncId } = await syncUpToItsLastJob({
      registry: registryFailingComplete(),
      shopifyClientFactory: emptyList,
    });
    await database
      .update(shopifySyncTable)
      .set({ updatedAt: new Date(Date.now() - 4 * 3_600_000) })
      .where(eq(shopifySyncTable.id, syncId));

    const taken = await inScope((scope) => resumeStalledSyncs(scope, SHOP_ID));

    expect(taken).toEqual({ resumed: [], finished: [syncId], errored: [] });
    const record = await findSync(syncId);
    expect(record.state).toEqual({ created: "completed" });
    expect(record.errorMessage ?? null).toBeNull();
  });
});

describe("a sync that lost its job", () => {
  const HOUR = 3_600_000;
  const lastChanged = (syncId: string, hoursAgo: number) =>
    database
      .update(shopifySyncTable)
      .set({ updatedAt: new Date(Date.now() - hoursAgo * HOUR) })
      .where(eq(shopifySyncTable.id, syncId));

  it("is taken up again with the job its record names", async () => {
    const options: SyncJobOptions = {
      shopifyClientFactory: clientAnswering({
        restGet: (_path, query) =>
          query.page_info === "second"
            ? { body: { customers: [customer(913002)] } }
            : {
                body: { customers: [customer(913001)] },
                nextPageInfo: "second",
              },
      }),
    };
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    const syncId = String(started.id);
    await runSyncJobs(options, 1);
    await dropQueuedSyncJobs();

    // Not while the record changed lately: its job may still be waiting.
    expect(
      await inScope((scope) => resumeStalledSyncs(scope, SHOP_ID))
    ).toEqual({ resumed: [], finished: [], errored: [] });

    await lastChanged(syncId, 4);
    const taken = await inScope((scope) => resumeStalledSyncs(scope, SHOP_ID));
    expect(taken.resumed).toEqual([syncId]);
    await runSyncJobs(options);

    const record = await findSync(syncId);
    expect(record.state).toEqual({ created: "completed" });
    expect((record.summary as SyncSummary).resumes).toBe(1);
    expect(await findCustomer(913002)).not.toBeNull();
  });

  it("is marked errored when it was taken up as often as it may be", async () => {
    const started = await inScope((scope) =>
      requestSync(scope, { shopId: SHOP_ID, models: ["shopifyCustomer"] })
    );
    const syncId = String(started.id);
    await dropQueuedSyncJobs();

    for (let round = 0; round < 3; round += 1) {
      await lastChanged(syncId, 4);
      const taken = await inScope((scope) =>
        resumeStalledSyncs(scope, SHOP_ID)
      );
      expect(taken.resumed).toEqual([syncId]);
      await dropQueuedSyncJobs();
    }
    await lastChanged(syncId, 4);
    const given = await inScope((scope) => resumeStalledSyncs(scope, SHOP_ID));

    expect(given).toEqual({ resumed: [], finished: [], errored: [syncId] });
    const record = await findSync(syncId);
    expect(record.state).toEqual({ created: "errored" });
    expect(record.errorMessage).toContain("lost its job");
    expect(await queuedSyncJobs()).toHaveLength(0);
  });
});

describe("the nightly reconciliation", () => {
  it("starts a sync of the last day for every installed shop", async () => {
    answerAdminApi({ rest: () => ({ body: {} }) });

    const { syncIds } = await reconcileAllShops(env);

    expect(syncIds.length).toBeGreaterThanOrEqual(1);
    const records = await inScope((scope) =>
      scope.api.internal.shopifySync.findMany({
        filter: { id: { in: syncIds } },
      })
    );
    const ofShop = records.find(
      (record: { shopId: string }) => String(record.shopId) === SHOP_ID
    );
    expect(ofShop.state).toEqual({ created: "running" });
    const hoursBack =
      (Date.now() - new Date(ofShop.syncSince).getTime()) / 3_600_000;
    expect(hoursBack).toBeGreaterThan(24.9);
    expect(hoursBack).toBeLessThan(25.1);
  });

  it("starts the other shops' syncs when one shop's cannot be started", async () => {
    // Authorized, but not stored as a shop: its sync cannot be started.
    const unknownShop = { shopDomain: "gone.myshopify.com", shopId: "7801" };
    await saveOfflineToken(database, env.SHOPIFY_API_KEY, unknownShop, {
      accessToken: "shpua_gone",
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: "shprt_gone",
      refreshTokenExpiresAt: Date.now() + 86_400_000,
      scope: "read_orders",
    });

    const result = await reconcileAllShops(env);
    await deleteCredentials(
      database,
      env.SHOPIFY_API_KEY,
      unknownShop.shopDomain
    );
    await dropQueuedSyncJobs();

    expect(result.failures).toEqual([
      { shopId: "7801", message: "Shop 7801 is not stored" },
    ]);
    const records = await inScope((scope) =>
      scope.api.internal.shopifySync.findMany({
        filter: { id: { in: result.syncIds } },
      })
    );
    expect(
      records.some(
        (record: { shopId: string }) => String(record.shopId) === SHOP_ID
      )
    ).toBe(true);
  });

  it("reads from the shop's last completed reconciliation, a week at most", async () => {
    const HOUR = 3_600_000;
    const OTHER_SHOP_ID = "7802";
    const now = Date.now();
    const storeSync = async (
      hoursAgo: number,
      state: string,
      summary: Partial<SyncSummary>
    ) => {
      const stored = await inScope((scope) =>
        scope.api.internal.shopifySync.create({
          shopId: OTHER_SHOP_ID,
          domain: "other.myshopify.com",
          state: { created: state },
          summary,
        })
      );
      await database
        .update(shopifySyncTable)
        .set({ createdAt: new Date(now - hoursAgo * HOUR) })
        .where(eq(shopifySyncTable.id, String(stored.id)));
    };
    const hoursBack = async () =>
      (now -
        (
          await inScope((scope) =>
            reconciliationSinceOf(scope, OTHER_SHOP_ID, now)
          )
        ).getTime()) /
      HOUR;

    // No reconciliation completed yet: the last day.
    expect(await hoursBack()).toBe(25);

    // Ten days ago the last one completed: a week, not ten days.
    await storeSync(240, "completed", { reconciliation: true });
    expect(await hoursBack()).toBe(168);

    // Three nights ago one completed; the runs since errored, were dry
    // runs, or were syncs someone asked for.
    await storeSync(72, "completed", { reconciliation: true });
    await storeSync(48, "errored", { reconciliation: true });
    await storeSync(24, "completed", { reconciliation: true, dryRun: true });
    await storeSync(12, "completed", {});
    expect(await hoursBack()).toBe(73);

    // Last night's completed: the last day again.
    await storeSync(24, "completed", { reconciliation: true });
    expect(await hoursBack()).toBe(25);
  });
});
