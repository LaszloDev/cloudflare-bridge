// The action pipeline. A model action is the file
// `api/models/<model>/actions/<action>.ts` with `run`, `onSuccess`, `options`
// and `params` exports; a global action is `api/actions/<name>.ts`. This
// module loads the file and calls it the way the action expects:
//
//   1. prepare the record (new, or loaded from the database with a snapshot)
//   2. build the context ({ params, record, api, logger, connections, ... })
//   3. await run(context)        — the action writes with save(record)
//   4. await onSuccess(context)  — same record; the write stays if this throws

import { RecordNotFoundError, RuntimeUsageError } from "./errors";
import {
  fileFieldsOf,
  fileKeysOfRow,
  storeFileInputs,
  withFileCleanup,
} from "./files";
import { modelMetadata, type ModelMetadata } from "./metadata";
import { findOne, maybeFindOne } from "./query";
import {
  createRecord,
  isNewRecord,
  type RecordData,
  type TrackedRecord,
} from "./record";
import {
  logSafeErrorCause,
  logSafeErrorMessage,
  workerLogger,
} from "./logger";
import { executorOf, storedValueExecutorOf, type RuntimeScope } from "./scope";
import {
  applyParams,
  deleteRecord,
  preventCrossShopDataAccess,
  save,
} from "./shim";
import { allocateId, normalizeInput } from "./write";

export type ActionType = "create" | "update" | "delete" | "custom";

export type Trigger = {
  type:
    | "api"
    | "shopify_webhook"
    | "shopify_sync"
    | "background_action"
    | "scheduler";
  [detail: string]: unknown;
};

// Action files are written against the platform's loosely typed context.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ActionContext = Record<string, any>;

export type ActionModule = {
  run?: (context: ActionContext) => Promise<unknown>;
  onSuccess?: (context: ActionContext) => Promise<unknown>;
  options?: { actionType?: ActionType; [option: string]: unknown };
  params?: Record<string, unknown>;
};

export type ActionLoader = () => Promise<ActionModule>;

export type ActionRegistry = {
  modelActions: Record<string, Record<string, ActionLoader>>;
  globalActions: Record<string, ActionLoader>;
};

/** What a model does when it has no action file for create/update/delete. */
const DEFAULT_MODEL_ACTIONS: Record<string, ActionModule> = {
  create: {
    run: async ({ params, record }) => {
      applyParams(params, record);
      await preventCrossShopDataAccess(params, record);
      await save(record);
    },
    options: { actionType: "create" },
  },
  update: {
    run: async ({ params, record }) => {
      applyParams(params, record);
      await preventCrossShopDataAccess(params, record);
      await save(record);
    },
    options: { actionType: "update" },
  },
  delete: {
    run: async ({ params, record }) => {
      await preventCrossShopDataAccess(params, record);
      await deleteRecord(record);
    },
    options: { actionType: "delete" },
  },
};

const loadModelAction = async (
  scope: RuntimeScope,
  modelName: string,
  actionName: string
): Promise<ActionModule> => {
  const loader = scope.runtime.registry.modelActions[modelName]?.[actionName];
  if (loader) return loader();
  const fallback = DEFAULT_MODEL_ACTIONS[actionName];
  if (fallback) return fallback;
  throw new RuntimeUsageError(
    `Model ${modelName} has no action "${actionName}"`
  );
};

/** True when `actionName` can be called on the model. */
export const hasModelAction = (
  scope: RuntimeScope,
  modelName: string,
  actionName: string
): boolean =>
  Boolean(scope.runtime.registry.modelActions[modelName]?.[actionName]) ||
  actionName in DEFAULT_MODEL_ACTIONS;

const baseContext = (scope: RuntimeScope, trigger: Trigger): ActionContext => ({
  api: scope.api,
  logger: scope.logger,
  connections: scope.connections,
  session: scope.session,
  trigger,
  request: scope.request,
  currentAppUrl: scope.currentAppUrl,
  config: scope.runtime.env,
  emails: scope.emails,
  scope: {},
});

const isPlainObject = (value: unknown): value is RecordData =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A signed-in shop may act only on its own records. Another shop's record,
 * or one with no shop, is reported as missing, as the read filter of the
 * previous platform did.
 */
const assertOwnRecord = (
  scope: RuntimeScope,
  model: ModelMetadata,
  existing: RecordData
): void => {
  const shopId = scope.session?.get("shop");
  if (!shopId) return;

  const ownerId =
    model.name === "shopifyShop"
      ? existing.id
      : model.links.has("shop")
        ? existing[model.links.get("shop")!.idField]
        : shopId;
  if (String(ownerId ?? "") !== String(shopId)) {
    throw new RecordNotFoundError(model.name, `id ${String(existing.id)}`);
  }
};

/**
 * Split caller input into the model's own fields (nested under the model name,
 * as actions expect) and the action's extra parameters (top level).
 */
const buildModelParams = (
  model: ModelMetadata,
  id: unknown,
  input: RecordData
): RecordData => {
  const fields: RecordData = {};
  const params: RecordData = {};
  const assign = (key: string, value: unknown) => {
    // The id names the record to act on; it is never a field to write. A
    // caller must not be able to redirect a write to another row with it.
    if (key === "id") return;
    if (
      model.stored.has(key) ||
      model.links.has(key) ||
      model.children.has(key)
    ) {
      fields[key] = value;
    } else {
      params[key] = value;
    }
  };

  for (const [key, value] of Object.entries(input)) {
    // Fields may also arrive already nested under the model's name.
    if (key === model.name && isPlainObject(value)) {
      for (const [fieldName, fieldValue] of Object.entries(value)) {
        assign(fieldName, fieldValue);
      }
    } else {
      assign(key, value);
    }
  }
  params[model.name] = fields;
  if (id !== undefined) params.id = String(id);
  return params;
};

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || value === "";

/**
 * Run a model action's `run` with the model's file fields looked after
 * (cloudflare-bridge/worker/runtime/files.ts): uploads among the params are stored first, so
 * `run` and `onSuccess` see a stored file, and afterwards every object the
 * record no longer names is deleted — a replaced file, the files of a
 * deleted record, the upload of a `run` that failed.
 *
 * A new record gets its id here when it has an upload, because the object's
 * key carries it. The shop in the key is the record's own, else the scope's;
 * only code without a signed-in shop may name it in the input.
 */
async function runWithFiles(
  scope: RuntimeScope,
  model: ModelMetadata,
  record: TrackedRecord,
  fields: RecordData,
  run: () => Promise<unknown>
): Promise<unknown> {
  if (fileFieldsOf(model.name).length === 0) return run();

  const existing = isNewRecord(record) ? {} : record.toJSON();
  const storedExecutor = storedValueExecutorOf(scope);
  const shopLink = model.links.get("shop");

  const shopId = (): string => {
    const givenShopId =
      shopLink && !scope.session
        ? normalizeInput(
            model,
            Object.fromEntries(
              [shopLink.name, shopLink.idField]
                .filter((key) => key in fields)
                .map((key) => [key, fields[key]])
            )
          )[shopLink.idField]
        : undefined;
    const resolved = [
      shopLink ? existing[shopLink.idField] : undefined,
      scope.session?.get("shop"),
      scope.connections.shopify.currentShopId,
      givenShopId,
    ].find((candidate) => !isBlank(candidate));
    if (isBlank(resolved)) {
      throw new RuntimeUsageError(
        `${model.name}: a file needs the shop it belongs to`
      );
    }
    return String(resolved);
  };

  const newKeys = await storeFileInputs(
    {
      env: scope.runtime.env,
      model,
      existing,
      shopId,
      recordId: async () => {
        if (isBlank(record.id)) {
          record.id = await allocateId(storedExecutor, model);
        }
        return String(record.id);
      },
    },
    fields
  );

  return withFileCleanup(
    scope.runtime.env,
    model.name,
    async () =>
      isBlank(record.id)
        ? []
        : fileKeysOfRow(
            model.name,
            await maybeFindOne(storedExecutor, model.name, record.id)
          ),
    run,
    newKeys
  );
}

export type ModelActionCall = {
  id?: unknown;
  input?: RecordData;
  trigger?: Trigger;
  /**
   * For a create action: the id the new record gets. Records mirrored from
   * Shopify keep Shopify's id; callers of the public API cannot choose one.
   */
  newRecordId?: unknown;
  /**
   * For a create action whose earlier run stored the record and then failed:
   * run the action again on the stored record (found by `newRecordId`), so
   * that its `onSuccess` completes. Without a stored record it is a normal
   * create.
   */
  resumeCreate?: boolean;
};

/**
 * Run an action and write one log line for the run: which action, what
 * triggered it, how long it took and how it ended. With the trace id on the
 * line, the actions one cause set off can be listed in order.
 */
async function logged<Result>(
  action: string,
  trigger: Trigger,
  recordId: () => unknown,
  run: () => Promise<Result>
): Promise<Result> {
  const startedAt = Date.now();
  const fields = () => ({
    event: "action",
    action,
    trigger: trigger.type,
    ...(recordId() === undefined ? {} : { recordId: String(recordId()) }),
    durationMs: Date.now() - startedAt,
  });
  try {
    const result = await run();
    // A sync runs an action per record, thousands in one run; its totals are
    // on the sync record. Only its failures get a line each.
    if (trigger.type !== "shopify_sync") {
      workerLogger.info(
        { ...fields(), outcome: "succeeded" },
        "Action finished"
      );
    }
    return result;
  } catch (error) {
    workerLogger.error(
      {
        ...fields(),
        outcome: "failed",
        error: logSafeErrorMessage(error),
        errorCause: logSafeErrorCause(error),
        errorName: error instanceof Error ? error.name : undefined,
      },
      "Action failed"
    );
    throw error;
  }
}

/** Run a model action and return the record it worked on. */
export async function runModelAction(
  scope: RuntimeScope,
  modelName: string,
  actionName: string,
  call: ModelActionCall = {}
): Promise<TrackedRecord> {
  let recordId: unknown = call.id ?? call.newRecordId;
  return logged(
    `${modelName}.${actionName}`,
    call.trigger ?? { type: "api" },
    () => recordId,
    async () => {
      const record = await runModelActionUnlogged(
        scope,
        modelName,
        actionName,
        call
      );
      recordId = record.id ?? recordId;
      return record;
    }
  );
}

async function runModelActionUnlogged(
  scope: RuntimeScope,
  modelName: string,
  actionName: string,
  call: ModelActionCall
): Promise<TrackedRecord> {
  const model = modelMetadata(scope.runtime.metadata, modelName);
  const actionModule = await loadModelAction(scope, modelName, actionName);
  const actionType: ActionType =
    actionModule.options?.actionType ??
    (actionName in DEFAULT_MODEL_ACTIONS
      ? (actionName as ActionType)
      : "custom");

  let record: TrackedRecord;
  if (actionType === "create") {
    const stored = call.resumeCreate
      ? await maybeFindOne(executorOf(scope), modelName, call.newRecordId)
      : null;
    record = createRecord(modelName, {
      ...(stored ? { existing: stored } : {}),
      linkFields: model.linkIdFields,
    });
    if (
      !stored &&
      call.newRecordId !== undefined &&
      call.newRecordId !== null
    ) {
      record.id = String(call.newRecordId);
    }
  } else {
    if (call.id === undefined || call.id === null) {
      throw new RuntimeUsageError(
        `${modelName}.${actionName} needs the id of the record`
      );
    }
    const existing = await findOne(executorOf(scope), modelName, call.id);
    assertOwnRecord(scope, model, existing);
    record = createRecord(modelName, {
      existing,
      linkFields: model.linkIdFields,
    });
  }

  const context: ActionContext = {
    ...baseContext(scope, call.trigger ?? { type: "api" }),
    params: buildModelParams(model, call.id, call.input ?? {}),
    record,
    model: { apiIdentifier: modelName },
  };

  const run = actionModule.run ?? DEFAULT_MODEL_ACTIONS[actionType]?.run;
  await runWithFiles(
    scope,
    model,
    record,
    context.params[model.name] as RecordData,
    async () => run?.(context)
  );
  await actionModule.onSuccess?.(context);
  return record;
}

/** Run a global action and return what its `run` returns. */
export async function runGlobalAction(
  scope: RuntimeScope,
  actionName: string,
  params: RecordData = {},
  trigger: Trigger = { type: "api" }
): Promise<unknown> {
  return logged(
    actionName,
    trigger,
    () => undefined,
    () => runGlobalActionUnlogged(scope, actionName, params, trigger)
  );
}

async function runGlobalActionUnlogged(
  scope: RuntimeScope,
  actionName: string,
  params: RecordData,
  trigger: Trigger
): Promise<unknown> {
  const loader = scope.runtime.registry.globalActions[actionName];
  if (!loader) {
    throw new RuntimeUsageError(`Unknown global action "${actionName}"`);
  }
  const actionModule = await loader();
  if (!actionModule.run) {
    throw new RuntimeUsageError(`Global action "${actionName}" has no run`);
  }
  const context: ActionContext = { ...baseContext(scope, trigger), params };
  const result = await actionModule.run(context);
  await actionModule.onSuccess?.(context);
  return result;
}
