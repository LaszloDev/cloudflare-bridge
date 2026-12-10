// `POST /api/gadget`: the one endpoint behind the admin app's client shim
// (cloudflare-bridge/web/). It carries the calls the previous platform's client made —
// model reads, model actions and global actions — for the signed-in shop.
//
// Access follows accessControl/permissions.gadget.ts (role
// shopify-app-users, generated into permissions.generated.ts): a model or
// action without a grant answers 403, and every read or record action is
// limited to the shop's own records by the grant's tenancy filter. Records
// reached through a relation follow their own model's read grant, and links
// set by an action must point at records the shop may read.

import { settings } from "bridge-app/settings";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { runGlobalAction, runModelAction } from "../runtime/actions";
import {
  CrossShopAccessError,
  InvalidRecordError,
  RecordNotFoundError,
  RuntimeUsageError,
} from "../runtime/errors";
import { MAX_FILE_BYTES, fileFieldsOf, isCopyUrlInput } from "../runtime/files";
import type { Filter } from "../runtime/filter";
import { modelMetadata, type Metadata } from "../runtime/metadata";
import {
  findFirst,
  findMany,
  maybeFindFirst,
  maybeFindOne,
  type FindManyOptions,
  type QueryExecutor,
  type SelectTree,
} from "../runtime/query";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../runtime/runtime";
import { executorOf, runInScope, type RuntimeScope } from "../runtime/scope";
import { stringifyWithDates } from "./dateWire";
import { shopifyAppUserPermissions, type Grant } from "bridge-app/generated/permissions.generated";
import { logServerError, publicMessageOf } from "./errors";
import { requireShopifySession, type AdminEnvironment } from "./session";
import { combineFilters, tenancyFilter } from "./tenancy";

const recordData = z.record(z.string(), z.unknown());

const findManyOptions = z
  .object({
    filter: z.unknown().optional(),
    select: recordData.nullish(),
    sort: z.unknown().optional(),
    search: z.string().nullish(),
    first: z.number().int().positive().nullish(),
    last: z.number().int().positive().nullish(),
    after: z.string().nullish(),
    before: z.string().nullish(),
  })
  .strict();

const requestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.enum(["findMany", "findFirst", "maybeFindFirst"]),
    model: z.string(),
    options: findManyOptions.optional(),
  }),
  z.object({
    operation: z.enum(["findOne", "maybeFindOne"]),
    model: z.string(),
    id: z.union([z.string(), z.number()]),
    options: z.object({ select: recordData.nullish() }).optional(),
  }),
  z.object({
    operation: z.literal("action"),
    model: z.string(),
    action: z.string(),
    id: z.union([z.string(), z.number()]).optional(),
    params: recordData.optional(),
    select: recordData.nullish(),
  }),
  z.object({
    operation: z.literal("globalAction"),
    action: z.string(),
    params: recordData.optional(),
  }),
]);

export type GadgetRequest = z.infer<typeof requestSchema>;

class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

/**
 * Tenancy for grants without a filter (`true`) on models that belong to a
 * shop. The permissions file grants these openly; the endpoint still limits
 * them to the signed-in shop. Models with a `shop` link use it; the app's
 * `tenancyPaths` setting names the ones that reach the shop through a link
 * path.
 */
const naturalTenancyOf = (
  metadata: Metadata,
  modelName: string
): string[][] | null => {
  if (modelName === "shopifyShop") return [["id"]];
  const pathsOfApp = settings.tenancyPaths[modelName];
  if (pathsOfApp) return pathsOfApp;
  return modelMetadata(metadata, modelName).links.has("shop")
    ? [["shopId"]]
    : null;
};

/** The grant as enforced: `true` narrowed to the model's natural tenancy. */
const effectiveGrant = (
  metadata: Metadata,
  modelName: string,
  grant: Grant
): Grant =>
  grant === true ? (naturalTenancyOf(metadata, modelName) ?? true) : grant;

/** What the signed-in shop may see and do, as filters. */
class AccessPolicy {
  constructor(
    readonly metadata: Metadata,
    readonly shopId: string
  ) {}

  /** Filter on readable records of a model; `false` when none are. */
  readFilter(modelName: string): Filter | null | false {
    const grant = shopifyAppUserPermissions.models[modelName]?.read;
    if (!grant || !this.metadata.has(modelName)) return false;
    return tenancyFilter(
      effectiveGrant(this.metadata, modelName, grant),
      this.shopId
    );
  }

  requireReadFilter(modelName: string): Filter | null {
    const filter = this.readFilter(modelName);
    if (filter === false) {
      throw new AccessDeniedError(`No read access to ${modelName}`);
    }
    return filter;
  }

  actionFilter(modelName: string, actionName: string): Filter | null {
    const grant =
      shopifyAppUserPermissions.models[modelName]?.actions[actionName];
    if (!grant || !this.metadata.has(modelName)) {
      throw new AccessDeniedError(`No access to ${modelName}.${actionName}`);
    }
    return tenancyFilter(
      effectiveGrant(this.metadata, modelName, grant),
      this.shopId
    );
  }

  /** A query executor whose relations only show readable records. */
  executor(scope: RuntimeScope): QueryExecutor {
    return {
      ...executorOf(scope),
      relationScope: (modelName) => this.readFilter(modelName),
    };
  }
}

const idFilter = (id: string | number): Filter => ({
  id: { equals: String(id) },
});

/** Reads with the shop's tenancy filter added to the caller's filter. */
async function handleRead(
  scope: RuntimeScope,
  request: Extract<
    GadgetRequest,
    {
      operation:
        | "findMany"
        | "findFirst"
        | "maybeFindFirst"
        | "findOne"
        | "maybeFindOne";
    }
  >,
  policy: AccessPolicy
): Promise<unknown> {
  const executor = policy.executor(scope);
  const tenancy = policy.requireReadFilter(request.model);

  if (request.operation === "findOne" || request.operation === "maybeFindOne") {
    const options: FindManyOptions = {
      filter: combineFilters(idFilter(request.id), tenancy),
      select: request.options?.select as SelectTree | undefined,
    };
    const record = await maybeFindFirst(executor, request.model, options);
    if (!record && request.operation === "findOne") {
      throw new RecordNotFoundError(request.model, `id ${String(request.id)}`);
    }
    return record ?? null;
  }

  const options: FindManyOptions = (request.options ?? {}) as FindManyOptions;
  const scopedOptions: FindManyOptions = {
    ...options,
    filter: combineFilters(options.filter, tenancy),
  };
  if (request.operation === "findFirst") {
    return findFirst(executor, request.model, scopedOptions);
  }
  if (request.operation === "maybeFindFirst") {
    return (
      (await maybeFindFirst(executor, request.model, scopedOptions)) ?? null
    );
  }
  const records = await findMany(executor, request.model, scopedOptions);
  return {
    records: [...records],
    pageInfo: {
      hasNextPage: records.hasNextPage,
      hasPreviousPage: records.hasPreviousPage,
      startCursor: records.startCursor ?? null,
      endCursor: records.endCursor ?? null,
    },
  };
}

/**
 * The id a link value names (`"1"`, `{ _link: "1" }`, `{ id: "1" }`), null
 * for an explicit unlink, undefined when the value is not a link.
 */
const linkedIdOf = (value: unknown): string | null | undefined => {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "object" && value !== undefined) {
    const link = value as { _link?: unknown; id?: unknown };
    const linked = link._link !== undefined ? link._link : link.id;
    if (linked === null) return null;
    if (typeof linked === "string" || typeof linked === "number") {
      return String(linked);
    }
  }
  return undefined;
};

/**
 * Every link an action's params set must point at a record the shop may
 * read: a create or update cannot attach a record to another shop's data.
 * Checked for `<link>` and `<link>Id`, at the top level and under the
 * model's name. Removing the `shop` link is refused too.
 */
async function assertLinkTargetsReadable(
  scope: RuntimeScope,
  policy: AccessPolicy,
  modelName: string,
  params: Record<string, unknown>
): Promise<void> {
  const model = modelMetadata(policy.metadata, modelName);
  const nested = params[modelName];
  const containers = [
    params,
    ...(nested && typeof nested === "object" && !Array.isArray(nested)
      ? [nested as Record<string, unknown>]
      : []),
  ];
  const executor = executorOf(scope);

  for (const container of containers) {
    for (const link of model.links.values()) {
      for (const key of [link.name, link.idField]) {
        if (!(key in container)) continue;
        const linkedId = linkedIdOf(container[key]);
        if (linkedId === undefined) {
          throw new RuntimeUsageError(
            `${modelName}.${key} is not a link value`
          );
        }
        if (linkedId === null) {
          if (link.name === "shop") {
            throw new AccessDeniedError(`${modelName} must keep its shop`);
          }
          continue;
        }
        const targetFilter = policy.readFilter(link.targetModel);
        if (targetFilter === false) {
          throw new AccessDeniedError(
            `${modelName}.${link.name} links a record the shop may not read`
          );
        }
        const target = await maybeFindFirst(executor, link.targetModel, {
          filter: combineFilters(idFilter(linkedId), targetFilter),
          select: { id: true },
        });
        // A link to a record that does not exist yet is allowed (Shopify
        // records arrive later); one to another shop's record is not.
        if (!target && targetFilter !== null) {
          const exists = await maybeFindFirst(executor, link.targetModel, {
            filter: idFilter(linkedId),
            select: { id: true },
          });
          if (exists || link.name === "shop") {
            throw new AccessDeniedError(
              `${modelName}.${link.name} links a record of another shop`
            );
          }
        }
      }
    }
  }
}

/**
 * A file field's `{ copyURL }` input makes the Worker fetch an address. That
 * form is for backend code; the browser sends the file itself.
 */
const assertNoCopyUrl = (
  modelName: string,
  params: Record<string, unknown>
): void => {
  const nested = params[modelName];
  const containers = [
    params,
    ...(nested && typeof nested === "object" && !Array.isArray(nested)
      ? [nested as Record<string, unknown>]
      : []),
  ];
  for (const [fieldName] of fileFieldsOf(modelName)) {
    if (containers.some((container) => isCopyUrlInput(container[fieldName]))) {
      throw new RuntimeUsageError(
        `${modelName}.${fieldName}: send the file itself, not copyURL`
      );
    }
  }
};

async function handleModelAction(
  scope: RuntimeScope,
  request: Extract<GadgetRequest, { operation: "action" }>,
  policy: AccessPolicy
): Promise<unknown> {
  const executor = executorOf(scope);
  const tenancy = policy.actionFilter(request.model, request.action);

  // The record acted on must be one of the shop's own.
  if (request.id !== undefined && tenancy) {
    const owned = await maybeFindFirst(executor, request.model, {
      filter: combineFilters(idFilter(request.id), tenancy),
      select: { id: true },
    });
    if (!owned) {
      throw new RecordNotFoundError(request.model, `id ${String(request.id)}`);
    }
  }
  await assertLinkTargetsReadable(
    scope,
    policy,
    request.model,
    request.params ?? {}
  );
  assertNoCopyUrl(request.model, request.params ?? {});

  const record = await runModelAction(scope, request.model, request.action, {
    id: request.id,
    input: request.params ?? {},
  });

  // Last line of defence: the record must still belong to the shop. A new
  // record that does not is removed again.
  if (tenancy) {
    const stillExists = await maybeFindOne(executor, request.model, record.id, {
      select: { id: true },
    });
    const stillOwned =
      stillExists &&
      (await maybeFindFirst(executor, request.model, {
        filter: combineFilters(idFilter(record.id as string), tenancy),
        select: { id: true },
      }));
    if (stillExists && !stillOwned) {
      if (request.id === undefined) {
        await scope.api.internal[request.model].delete(record.id);
      }
      throw new AccessDeniedError(
        `${request.model}.${request.action} would leave a record outside the shop`
      );
    }
  }

  // A deleting action leaves nothing to return.
  return (
    (await maybeFindOne(policy.executor(scope), request.model, record.id, {
      select: request.select as SelectTree | undefined,
    })) ?? null
  );
}

async function handleGlobalAction(
  scope: RuntimeScope,
  request: Extract<GadgetRequest, { operation: "globalAction" }>
): Promise<unknown> {
  if (!shopifyAppUserPermissions.globalActions.includes(request.action)) {
    throw new AccessDeniedError(`No access to ${request.action}`);
  }
  return (
    (await runGlobalAction(scope, request.action, request.params ?? {})) ?? null
  );
}

const errorResponse = (context: Context, error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof AccessDeniedError) {
    return context.json(
      { error: { code: "GGT_PERMISSION_DENIED", message } },
      403
    );
  }
  if (error instanceof RecordNotFoundError) {
    return context.json({ error: { code: error.code, message } }, 404);
  }
  if (error instanceof InvalidRecordError) {
    return context.json(
      {
        error: {
          code: error.code,
          message,
          validationErrors: error.validationErrors,
        },
      },
      422
    );
  }
  if (error instanceof CrossShopAccessError) {
    return context.json({ error: { code: error.code, message } }, 403);
  }
  if (error instanceof RuntimeUsageError) {
    return context.json(
      { error: { code: "GGT_INVALID_REQUEST", message } },
      400
    );
  }
  const reference = logServerError("Admin API call failed", error);
  const publicMessage = publicMessageOf(error);
  return context.json(
    {
      error: {
        code: "GGT_INTERNAL_ERROR",
        message: publicMessage ?? `Internal error (reference ${reference})`,
        reference,
      },
    },
    500
  );
};

export const gadgetRoutes = new Hono<AdminEnvironment>();

gadgetRoutes.use("*", requireShopifySession);

/**
 * Largest request body, checked before the body is parsed. The largest honest
 * one carries a file of `MAX_FILE_BYTES` as base64 (4 bytes for 3) beside its
 * other params.
 */
const MAX_REQUEST_BYTES = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 1024 * 1024;

gadgetRoutes.use(
  "*",
  bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: (context) =>
      context.json(
        {
          error: {
            code: "GGT_INVALID_REQUEST",
            message: "The request is too large",
          },
        },
        413
      ),
  })
);

gadgetRoutes.post("/", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { error: { code: "GGT_INVALID_REQUEST", message: "Body is not JSON" } },
      400
    );
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return context.json(
      { error: { code: "GGT_INVALID_REQUEST", message: parsed.error.message } },
      400
    );
  }

  const shopId = context.get("shopId");
  const runtime = createRuntime(context.env, { registry: actionRegistry });
  const scope = createScope(runtime, {
    shopId,
    userId: context.get("userId"),
    actor: context.get("actor"),
    request: context.req.raw,
  });

  const policy = new AccessPolicy(runtime.metadata, shopId);

  try {
    const data = await runInScope(scope, () => {
      const request = parsed.data;
      if (request.operation === "action") {
        return handleModelAction(scope, request, policy);
      }
      if (request.operation === "globalAction") {
        return handleGlobalAction(scope, request);
      }
      return handleRead(scope, request, policy);
    });
    // Date values are marked so the browser gets Date objects back, and
    // only for those (see dateWire.ts).
    return context.body(stringifyWithDates({ data }), 200, {
      "content-type": "application/json",
    });
  } catch (error) {
    return errorResponse(context, error);
  }
});
