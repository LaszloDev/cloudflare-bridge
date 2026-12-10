// The Hono application: routes only. index.ts adds the queue consumer.

import { settings } from "bridge-app/settings";
import { eq, sql } from "drizzle-orm";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";

import { openDatabase } from "./db/client";
import { serveAdminPage } from "./http/adminPage";
import { accountRoutes } from "./http/accountRoutes";
import { betterAuthRoutes } from "./http/betterAuthRoutes";
import { logServerError } from "./http/errors";
import { fileRoutes } from "./http/fileRoutes";
import { gadgetRoutes } from "./http/gadgetRoutes";
import { buildRoutes, routePaths } from "./http/routes";
import { checkSession } from "./http/session";
import { standaloneAuthRoutes } from "./http/standaloneAuth";
import { jobs } from "bridge-app/db/schema";
import { enqueueJob } from "./jobs/enqueue";
import {
  FORWARDED_JOB_PATH,
  forwardedJobSchema,
  JOB_STILL_RUNNING_STATUS,
} from "./jobs/forward";
import type { JobMessage } from "./jobs/message";
import {
  failJobOutOfDeliveries,
  isStillRunning,
  processJob,
} from "./jobs/process";
import { MAX_DELIVERIES } from "./jobs/queues";
import { API_KEY_HEADER, isApiKeyAuthOn } from "./lib/auth/createAuth";
import { issueServiceKey } from "./lib/auth/serviceUser";
import { isBannedStaffMember } from "./lib/auth/accountSession";
import { provisionStaffAccount } from "./lib/auth/staffAccount";
import {
  isNonProductionEnvironment,
  resolveEnvironmentName,
} from "./lib/environment";
import { authorizeShop } from "./lib/shopify/authorizeShop";
import { findCredentialsByDomain } from "./lib/shopify/credentials";
import { shopifyAppConfigOf } from "./lib/shopify/shopifyApi";
import { requestSync } from "./lib/shopify/sync/runSync";
import { ShopifyTokenError } from "./lib/shopify/tokenExchange";
import {
  deliveryOf,
  loadWebhookEvent,
  receiveWebhook,
  WEBHOOK_PATH,
} from "./lib/shopify/webhooks/events";
import { handleDelivery } from "./lib/shopify/webhooks/handleDelivery";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope, getMetadata } from "./runtime/runtime";
import { maybeFindOne } from "./runtime/query";
import { executorOf, runInScope } from "./runtime/scope";
import { upsertStatements } from "./runtime/write";
import { FILE_PATH_PREFIX } from "./lib/files/fileToken";
import { SIGNATURE_HEADER, verifyBody } from "./lib/signature";
import {
  currentTrace,
  newTraceId,
  runWithTrace,
  type Trace,
} from "./lib/trace";
import { workerLogger } from "./runtime/logger";

type AppContext = Context<{ Bindings: Env }>;

/** Records per import request: each is one database round trip. */
const IMPORT_BATCH_LIMIT = 100;

const app = new Hono<{ Bindings: Env }>();

/** Answers carry the request's trace id in this header. */
export const TRACE_HEADER = "x-trace-id";

/**
 * The path as the logs name it. A stored file's address ends in a token that
 * opens the file, so the token is left out.
 */
const loggedPathOf = (path: string): string =>
  path.startsWith(FILE_PATH_PREFIX) ? `${FILE_PATH_PREFIX}:token` : path;

/**
 * Every API and route request starts a trace (cloudflare-bridge/worker/lib/trace.ts): its log lines, the
 * actions it runs and the jobs it queues carry one id, which the answer
 * names. A forwarded job continues the trace of its queue message instead.
 */
const traceRequest: MiddlewareHandler<{ Bindings: Env }> = async (
  context,
  next
) => {
  // A forwarded job is not a cause of its own: it runs in its job's trace.
  if (context.req.path === FORWARDED_JOB_PATH) return next();
  const trace: Trace = {
    traceId: newTraceId(),
    origin: "request",
    fields: {
      route: `${context.req.method} ${loggedPathOf(context.req.path)}`,
    },
  };
  const startedAt = Date.now();
  await runWithTrace(trace, async () => {
    await next();
    workerLogger.info(
      {
        event: "request",
        status: context.res.status,
        durationMs: Date.now() - startedAt,
      },
      "Request finished"
    );
  });
  // Read after the request: a delivery stored earlier keeps its first trace.
  context.header(TRACE_HEADER, trace.traceId);
};

app.use("/api/*", traceRequest);
// The storefront and email-link routes of api/routes/ sit beside the page.
for (const path of routePaths()) app.use(path, traceRequest);

/**
 * Liveness + configuration check. Reports which environment answered, whether
 * the database answers, and whether each secret is present — never a secret
 * value.
 */
app.get("/api/health", async (context) => {
  let databaseReachable = false;
  try {
    await openDatabase(context.env).run(sql`select 1`);
    databaseReachable = true;
  } catch {
    databaseReachable = false;
  }

  let environment: string | null = null;
  try {
    environment = resolveEnvironmentName(context.env, context.req.url);
  } catch {
    environment = null;
  }

  return context.json({
    status: databaseReachable && environment ? "healthy" : "degraded",
    environment,
    shopifyApiKey: context.env.SHOPIFY_API_KEY ?? null,
    shopifyApiVersion: context.env.SHOPIFY_API_VERSION,
    database: databaseReachable,
    secrets: {
      SHOPIFY_API_SECRET: Boolean(context.env.SHOPIFY_API_SECRET),
      QUEUE_FORWARD_SECRET: Boolean(context.env.QUEUE_FORWARD_SECRET),
      BETTER_AUTH_SECRET: isApiKeyAuthOn(context.env),
      AGENT_API_KEY: Boolean(context.env.AGENT_API_KEY),
    },
  });
});

/**
 * Read a request body that must carry a fresh QUEUE_FORWARD_SECRET signature.
 * Returns the parsed JSON, or the error response to send.
 */
const readSignedJson = async (
  context: AppContext
): Promise<{ json: unknown } | { response: Response }> => {
  const secret = context.env.QUEUE_FORWARD_SECRET;
  if (!secret) {
    return { response: context.json({ error: "NOT_CONFIGURED" }, 503) };
  }

  const body = await context.req.text();
  const signed = await verifyBody(
    secret,
    body,
    context.req.header(SIGNATURE_HEADER)
  );
  if (!signed) {
    return { response: context.json({ error: "INVALID_SIGNATURE" }, 401) };
  }

  try {
    return { json: JSON.parse(body) };
  } catch {
    return { response: context.json({ error: "INVALID_BODY" }, 400) };
  }
};

// Every Preview knows QUEUE_FORWARD_SECRET (it has to, to verify what
// production sends), so a Preview can produce a valid signature. Production
// therefore accepts NO request signed with it: the routes below exist only
// in a Preview and in local dev. Any other value of ENVIRONMENT, a missing
// one included, counts as production.
const notInProduction = (context: AppContext): Response | null =>
  isNonProductionEnvironment(context.env)
    ? null
    : context.json({ error: "NOT_FOUND" }, 404);

/**
 * Preview only: run a job the production queue consumer forwarded here. A
 * failed job answers 500 so the queue retries it. A job that an earlier
 * attempt still holds answers 409; when the request says it is the queue's
 * last delivery, the job is marked failed first, as the consumer does for a
 * job of its own.
 */
app.post(FORWARDED_JOB_PATH, async (context) => {
  if (context.env.ENVIRONMENT !== "preview") {
    return context.json({ error: "NOT_FOUND" }, 404);
  }

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = forwardedJobSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const { deliveryAttempt, ...jobMessage } = parsed.data;

  const ownEnvironment = resolveEnvironmentName(context.env, context.req.url);
  if (jobMessage.environment !== ownEnvironment) {
    return context.json({ error: "WRONG_ENVIRONMENT" }, 409);
  }

  const outcome = await processJob(context.env, jobMessage);
  if (isStillRunning(outcome)) {
    if (deliveryAttempt !== undefined && deliveryAttempt >= MAX_DELIVERIES) {
      await failJobOutOfDeliveries(
        context.env,
        jobMessage.jobId,
        outcome.runningSince
      );
    }
    return context.json(outcome, JOB_STILL_RUNNING_STATUS);
  }
  return context.json(outcome, outcome.ok ? 200 : 500);
});

/**
 * Test hook, not in production: queue a `ping` job from this deployment and
 * return its id. Exercises the whole pipeline (enqueue → queue → consumer →
 * run).
 */
app.post("/api/internal/jobs/ping", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const environment = resolveEnvironmentName(context.env, context.req.url);
  const { jobId } = await enqueueJob(context.env, environment, "ping", {
    sentAt: new Date().toISOString(),
  });
  return context.json({ jobId, environment });
});

// Strict: a captured forward of a job (`{ jobId, environment, ... }`, signed
// with the same secret) must not pass as a request to these hooks.
const enqueueRequestSchema = z
  .object({
    action: z.string().min(1),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

/**
 * Jobs that read every shop of the database unless they name one (the app's
 * `jobsNeedingShopOnPreview` setting). A Preview shares its database with
 * the other Previews, so a run started by hand there must name its shop.
 */
const namesNoShopWhereItMust = (
  context: AppContext,
  request: z.infer<typeof enqueueRequestSchema>
): Response | null => {
  if (context.env.ENVIRONMENT !== "preview") return null;
  if (!settings.jobsNeedingShopOnPreview.includes(request.action)) return null;
  const shopId = request.params.shopId;
  return typeof shopId === "string" && shopId.trim() !== ""
    ? null
    : context.json({ error: "SHOP_ID_REQUIRED" }, 400);
};

/**
 * Test hook, not in production: queue any job from this deployment, for
 * example `global:<action>` or `model:<model>.<action>`.
 */
app.post("/api/internal/jobs/enqueue", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = enqueueRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const withoutShop = namesNoShopWhereItMust(context, parsed.data);
  if (withoutShop) return withoutShop;

  const environment = resolveEnvironmentName(context.env, context.req.url);
  const { jobId } = await enqueueJob(
    context.env,
    environment,
    parsed.data.action,
    parsed.data.params
  );
  return context.json({ jobId, environment });
});

/** A run-now answer names its job here, before the job has finished. */
export const JOB_ID_HEADER = "x-job-id";

/** How often a run-now answer sends a byte while its job runs. */
const RUN_NOW_KEEP_ALIVE_MS = 10_000;

/**
 * Test hook, not in production: run any job inside this request, without the
 * queue and its retries. The job goes through `processJob`, as a queued job
 * does, so its row, trace, status and result are recorded the same way.
 *
 * The answer starts at once (status 200, the job id in a header) and its body
 * is a space every few seconds, then one JSON object with the outcome: no
 * client or proxy sees an idle connection, and the body as a whole still
 * parses as JSON. A job that failed answers 200 too, with `ok: false`. The
 * caller must stay connected until the body ends: the platform can end the
 * job when the connection closes.
 */
app.post("/api/internal/jobs/run-now", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = enqueueRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const withoutShop = namesNoShopWhereItMust(context, parsed.data);
  if (withoutShop) return withoutShop;

  const environment = resolveEnvironmentName(context.env, context.req.url);
  const jobId = crypto.randomUUID();
  const jobMessage: JobMessage = {
    jobId,
    environment,
    action: parsed.data.action,
    params: parsed.data.params,
    traceId: currentTrace()?.traceId,
  };

  const encoder = new TextEncoder();
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let callerGone = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      keepAlive = setInterval(
        () => controller.enqueue(encoder.encode(" ")),
        RUN_NOW_KEEP_ALIVE_MS
      );
      const finish = (answer: unknown) => {
        clearInterval(keepAlive);
        if (callerGone) return;
        controller.enqueue(encoder.encode(JSON.stringify(answer)));
        controller.close();
      };
      processJob(context.env, jobMessage).then(
        (outcome) => finish({ jobId, environment, ...outcome }),
        (error: unknown) => {
          const reference = logServerError("Run-now job failed", error);
          finish({
            jobId,
            environment,
            ok: false,
            error: "RUN_FAILED",
            reference,
          });
        }
      );
    },
    cancel() {
      callerGone = true;
      clearInterval(keepAlive);
    },
  });
  return new Response(body, {
    headers: { "content-type": "application/json", [JOB_ID_HEADER]: jobId },
  });
});

const jobStatusRequestSchema = z.object({ jobId: z.string().min(1) });

/** Test hook, not in production: read one job's status and outcome. */
app.post("/api/internal/jobs/status", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = jobStatusRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);

  const [job] = await openDatabase(context.env)
    .select()
    .from(jobs)
    .where(eq(jobs.id, parsed.data.jobId))
    .limit(1);
  if (!job) return context.json({ error: "NOT_FOUND" }, 404);
  return context.json(job);
});

/**
 * Import hook, not in production: the stored fields of every model, so an
 * importer knows what it may send.
 */
app.post("/api/internal/import/models", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const models: Record<string, { fields: Record<string, string> }> = {};
  for (const [modelName, model] of getMetadata()) {
    models[modelName] = {
      fields: Object.fromEntries(
        [...model.stored.values()].map((field) => [field.name, field.kind])
      ),
    };
  }
  return context.json({ models });
});

const importRecordsSchema = z.object({
  model: z.string().min(1),
  records: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .max(IMPORT_BATCH_LIMIT),
});

/**
 * Import hook, not in production: write records with their ids, straight to
 * the tables (no action runs, as with `api.internal`). A record that exists
 * is updated. Used to fill a dev database from another environment.
 */
app.post("/api/internal/import/records", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = importRecordsSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const metadata = getMetadata();
  if (!metadata.has(parsed.data.model)) {
    return context.json({ error: "UNKNOWN_MODEL" }, 400);
  }

  const executor = { database: openDatabase(context.env), metadata };
  const failed: { id: unknown; message: string }[] = [];
  // A failed statement's message carries the row's values; report only the
  // database's own error text.
  const describeFailure = (error: unknown): string => {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error) return cause.message;
    return error instanceof Error
      ? error.message.split("\n")[0]!.slice(0, 200)
      : String(error);
  };

  const prepared: { id: unknown; statements: unknown[] }[] = [];
  for (const record of parsed.data.records) {
    try {
      if (record.id === null || record.id === undefined || record.id === "") {
        throw new Error("record has no id");
      }
      prepared.push(upsertStatements(executor, parsed.data.model, record));
    } catch (error) {
      failed.push({ id: record.id, message: describeFailure(error) });
    }
  }

  // One round trip for the whole request. If it fails, the batch is rolled
  // back and the records are written one by one to find the faulty ones.
  let written = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const database = executor.database as any;
  const allStatements = prepared.flatMap((entry) => entry.statements);
  try {
    if (allStatements.length === 1) await allStatements[0];
    else if (allStatements.length > 1) await database.batch(allStatements);
    written = prepared.length;
  } catch {
    for (const entry of prepared) {
      try {
        if (entry.statements.length === 1) await entry.statements[0];
        else await database.batch(entry.statements);
        written += 1;
      } catch (error) {
        failed.push({ id: entry.id, message: describeFailure(error) });
      }
    }
  }
  return context.json({ written, failed });
});

/**
 * First call of the embedded admin app (and after every reload): verifies the
 * App Bridge session token and, on a shop's first visit to this environment,
 * exchanges it for an offline token and creates the shop row.
 */
app.post("/api/shopify/session", async (context) => {
  const check = await checkSession(context);
  if (!check.ok) return check.response;

  // Opened outside the Shopify admin (session cookie): there is no token to
  // exchange, so the shop must have been authorized here before.
  const sessionToken = check.sessionToken;
  if (sessionToken === undefined) {
    const stored = await findCredentialsByDomain(
      openDatabase(context.env),
      context.env.SHOPIFY_API_KEY,
      check.session.shopDomain
    );
    if (!stored) {
      return context.json(
        {
          error: "SHOP_NOT_AUTHORIZED",
          message: "Open the app once from the Shopify admin",
        },
        401
      );
    }
    if (
      await isBannedStaffMember(
        context.env,
        stored.shopId,
        check.session.userId
      )
    ) {
      return context.json({ error: "ACCOUNT_BANNED" }, 403);
    }
    return context.json({
      shopId: stored.shopId,
      shopDomain: check.session.shopDomain,
      userId: check.session.userId ?? null,
      environment: resolveEnvironmentName(context.env, context.req.url),
    });
  }

  const runtime = createRuntime(context.env, { registry: actionRegistry });
  const scope = createScope(runtime, { request: context.req.raw });
  try {
    const shop = await runInScope(scope, () =>
      authorizeShop({
        database: runtime.database,
        appCredentials: shopifyAppConfigOf(context.env)!,
        shopDomain: check.session.shopDomain,
        sessionToken,
        writeShop: async (shopRecord) => {
          await scope.api.internal.shopifyShop.upsert(shopRecord);
        },
      })
    );
    const staffMemberId = check.session.userId;
    if (staffMemberId) {
      try {
        // The account of the person who opened the app
        // (cloudflare-bridge/worker/lib/auth/accounts.ts), made on their first visit.
        await provisionStaffAccount(context.env, context.req.raw, {
          shopId: shop.shopId,
          shopifyUserId: staffMemberId,
        });
      } catch (error) {
        // The app works without the account; the next visit makes it.
        logServerError("Account could not be stored at app open", error);
      }
    }
    if (await isBannedStaffMember(context.env, shop.shopId, staffMemberId)) {
      return context.json({ error: "ACCOUNT_BANNED" }, 403);
    }
    return context.json({
      shopId: shop.shopId,
      shopDomain: shop.shopDomain,
      userId: check.session.userId ?? null,
      environment: resolveEnvironmentName(context.env, context.req.url),
    });
  } catch (error) {
    const reference = logServerError("Shop authorization failed", error);
    const status = error instanceof ShopifyTokenError ? 502 : 500;
    return context.json(
      {
        error: "SHOP_AUTHORIZATION_FAILED",
        message: `The app could not be authorized for this shop (reference ${reference})`,
        reference,
      },
      status
    );
  }
});

/**
 * Shopify's webhook deliveries. The delivery is verified and stored, its
 * processing is queued, and Shopify gets its answer at once.
 */
app.post(WEBHOOK_PATH, async (context) => {
  const result = await receiveWebhook(context.env, context.req.raw);
  return context.json(result.body, result.status);
});

const replayRequestSchema = z.union([
  z.object({ eventId: z.string().min(1), dryRun: z.boolean().default(true) }),
  z.object({
    topic: z.string().min(1),
    shopDomain: z.string().min(1),
    payload: z.record(z.string(), z.unknown()),
    dryRun: z.boolean().default(true),
  }),
]);

/**
 * Test hook, not in production: run a stored delivery, or a payload given in
 * the request, through the webhook handling. As a dry run (the default)
 * nothing is written and the answer lists, per record, the fields whose
 * mapped value differs from the stored one.
 */
app.post("/api/internal/webhooks/replay", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = replayRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const appConfig = shopifyAppConfigOf(context.env);
  if (!appConfig) return context.json({ error: "NOT_CONFIGURED" }, 503);

  let delivery;
  if ("eventId" in parsed.data) {
    const event = await loadWebhookEvent(context.env, parsed.data.eventId);
    if (!event) return context.json({ error: "NOT_FOUND" }, 404);
    delivery = deliveryOf(event);
  } else {
    delivery = {
      apiKey: appConfig.apiKey,
      shopDomain: parsed.data.shopDomain,
      topic: parsed.data.topic,
      payloadText: JSON.stringify(parsed.data.payload),
    };
  }
  try {
    return context.json(
      await handleDelivery(context.env, delivery, {
        dryRun: parsed.data.dryRun,
      })
    );
  } catch (error) {
    const reference = logServerError("Webhook replay failed", error);
    return context.json({ error: "REPLAY_FAILED", reference }, 500);
  }
});

const adminGraphqlRequestSchema = z.union([
  z.object({
    shopDomain: z.string().min(1),
    query: z.string().min(1),
    variables: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    shopDomain: z.string().min(1),
    restPath: z.string().regex(/^[a-z0-9_/]+\.json$/),
    restQuery: z.record(z.string(), z.string()).optional(),
  }),
]);

/**
 * Test hook, Preview only: run an Admin GraphQL operation, or a REST GET, as
 * the Preview's Shopify app. For checking a mapping against what Shopify returns, and for
 * causing a real webhook from a test.
 */
app.post("/api/internal/shopify/graphql", async (context) => {
  if (context.env.ENVIRONMENT !== "preview") {
    return context.json({ error: "NOT_FOUND" }, 404);
  }

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = adminGraphqlRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const appConfig = shopifyAppConfigOf(context.env);
  if (!appConfig) return context.json({ error: "NOT_CONFIGURED" }, 503);

  const runtime = createRuntime(context.env, { registry: actionRegistry });
  const credentials = await findCredentialsByDomain(
    runtime.database,
    appConfig.apiKey,
    parsed.data.shopDomain
  );
  if (!credentials) return context.json({ error: "SHOP_NOT_AUTHORIZED" }, 404);
  try {
    const client = runtime.shopifyClientFactory(credentials.shopId);
    if ("restPath" in parsed.data) {
      return context.json(
        await client.restGet!(parsed.data.restPath, parsed.data.restQuery)
      );
    }
    const data = await client.graphql(parsed.data.query, parsed.data.variables);
    return context.json({ data });
  } catch (error) {
    return context.json(
      {
        error: "GRAPHQL_FAILED",
        message: error instanceof Error ? error.message.slice(0, 2000) : "",
      },
      502
    );
  }
});

const serviceKeyRequestSchema = z
  .object({ shopDomain: z.string().min(1) })
  .strict();

/**
 * Test hook, Preview only: a new API key of the shop's service user, so a
 * test can call the API and open the admin app as that user (send the key in
 * the `x-api-key` header). The service user is made on the first call; every
 * call revokes the keys handed out before. The key is in this answer only:
 * it is not stored and not logged. The shop must have installed the app
 * here.
 */
app.post("/api/internal/auth/service-key", async (context) => {
  if (context.env.ENVIRONMENT !== "preview") {
    return context.json({ error: "NOT_FOUND" }, 404);
  }

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = serviceKeyRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const appConfig = shopifyAppConfigOf(context.env);
  if (!appConfig || !isApiKeyAuthOn(context.env)) {
    return context.json({ error: "NOT_CONFIGURED" }, 503);
  }

  const credentials = await findCredentialsByDomain(
    openDatabase(context.env),
    appConfig.apiKey,
    parsed.data.shopDomain
  );
  if (!credentials) return context.json({ error: "SHOP_NOT_AUTHORIZED" }, 404);

  const issued = await issueServiceKey(context.env, context.req.raw, {
    shopId: credentials.shopId,
    shopDomain: credentials.shopDomain,
  });
  if (!issued) return context.json({ error: "NOT_CONFIGURED" }, 503);
  // Names the key by its id; the key itself is never logged.
  workerLogger.info(
    {
      shopDomain: credentials.shopDomain,
      userId: issued.userId,
      apiKeyId: issued.apiKeyId,
      expiresAt: issued.expiresAt?.toISOString() ?? null,
    },
    "Service key issued"
  );
  return context.json(
    {
      apiKey: issued.apiKey,
      headerName: API_KEY_HEADER,
      shopId: credentials.shopId,
      shopDomain: credentials.shopDomain,
      userId: issued.userId,
      expiresAt: issued.expiresAt?.toISOString() ?? null,
    },
    // The answer carries a secret: no cache may keep it.
    200,
    { "cache-control": "no-store" }
  );
});

const syncRequestSchema = z.union([
  z.object({ syncId: z.string().min(1) }),
  z.object({
    shopDomain: z.string().min(1),
    models: z.array(z.string().min(1)).optional(),
    /** ISO time; everything when absent. */
    syncSince: z.iso.datetime({ offset: true }).optional(),
    force: z.boolean().optional(),
    dryRun: z.boolean().default(true),
  }),
]);

/**
 * Test hook, not in production: start a sync from Shopify for one shop, or
 * read how a sync stands. A dry run (the default) writes nothing and counts
 * where Shopify's data differs from the stored data.
 */
app.post("/api/internal/shopify/sync", async (context) => {
  const blocked = notInProduction(context);
  if (blocked) return blocked;

  const signed = await readSignedJson(context);
  if ("response" in signed) return signed.response;

  const parsed = syncRequestSchema.safeParse(signed.json);
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const appConfig = shopifyAppConfigOf(context.env);
  if (!appConfig) return context.json({ error: "NOT_CONFIGURED" }, 503);
  const request = parsed.data;

  const runtime = createRuntime(context.env, { registry: actionRegistry });
  const scope = createScope(runtime);
  try {
    return await runInScope(scope, async () => {
      if ("syncId" in request) {
        const sync = await maybeFindOne(
          executorOf(scope),
          "shopifySync",
          request.syncId
        );
        return sync
          ? context.json({ sync })
          : context.json({ error: "NOT_FOUND" }, 404);
      }
      const credentials = await findCredentialsByDomain(
        runtime.database,
        appConfig.apiKey,
        request.shopDomain
      );
      if (!credentials) {
        return context.json({ error: "SHOP_NOT_AUTHORIZED" }, 404);
      }
      const sync = await requestSync(scope, {
        shopId: credentials.shopId,
        models: request.models,
        syncSince: request.syncSince ? new Date(request.syncSince) : undefined,
        force: request.force,
        dryRun: request.dryRun,
      });
      return context.json({ syncId: String(sync.id) });
    });
  } catch (error) {
    const reference = logServerError("Sync request failed", error);
    return context.json({ error: "SYNC_FAILED", reference }, 500);
  }
});

/** Model reads, model actions and global actions of the admin app. */
// Sign-in and sign-out of the app opened outside the Shopify admin.
app.route("/", standaloneAuthRoutes);
// better-auth's endpoints (impersonation); 404 without BETTER_AUTH_SECRET.
app.route("/", betterAuthRoutes);

// The accounts of the signed-in shop, for its admins.
app.route("/api/accounts", accountRoutes);

app.route("/api/gadget", gadgetRoutes);
// Stored files (a file field's `url`); the signed token is the permission.
app.route("/api/files", fileRoutes);

app.all("/api/*", (context) => context.json({ error: "NOT_FOUND" }, 404));

/** The routes of api/routes/ (checkout, quote, shipping, email links). */
app.route("/", buildRoutes());

/** Everything else is the admin SPA. */
app.get("*", serveAdminPage);

app.notFound((context) => context.json({ error: "NOT_FOUND" }, 404));

/**
 * An error no route caught. Logged without the values a failed database
 * statement carries, reported, and answered with a reference to the log.
 */
app.onError((error, context) => {
  const reference = logServerError("Unhandled error", error);
  return context.json({ error: "INTERNAL_ERROR", reference }, 500);
});

export default app;
