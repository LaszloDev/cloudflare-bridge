// The `api` object: `api.<model>.findMany(...)`, `api.<model>.create(...)`,
// `api.internal.<model>.update(...)`, `api.<globalAction>(...)`,
// `api.enqueue(...)` — the calls the action and lib code already makes.
//
// `api.<model>` writes run the model's action file (run + onSuccess).
// `api.internal.<model>` writes go straight to the table.
//
// Reads are not shop-scoped here: inside the backend the api acts for the
// system, as before. The HTTP layer scopes what a signed-in shop may see.

import { enqueueJob } from "../jobs/enqueue";
import { resolveEnvironmentName } from "../lib/environment";
import {
  hasModelAction,
  runGlobalAction,
  runModelAction,
  type Trigger,
} from "./actions";
import { RuntimeUsageError } from "./errors";
import { fileKeysOfRow, withFileCleanup } from "./files";
import type { Filter } from "./filter";
import { runGraphqlQuery } from "./graphqlQuery";
import { modelMetadata } from "./metadata";
import {
  findFirst,
  findIdsMatching,
  findMany,
  findOne,
  maybeFindFirst,
  maybeFindOne,
  type FindManyOptions,
  type FindOneOptions,
  type SelectTree,
} from "./query";
import type { RecordData } from "./record";
import { executorOf, storedValueExecutorOf, type RuntimeScope } from "./scope";
import {
  deleteRow,
  deleteRows,
  insertRow,
  insertRows,
  updateRow,
  upsertRow,
} from "./write";

/** Identifies an action function, so `api.enqueue(api.someAction)` works. */
export type ActionReference =
  | { kind: "global"; actionName: string }
  | { kind: "model"; modelName: string; actionName: string };

const ACTION_REFERENCE = Symbol("actionReference");

const withReference = <Callable extends object>(
  callable: Callable,
  reference: ActionReference
): Callable =>
  Object.defineProperty(callable, ACTION_REFERENCE, { value: reference });

export const actionReferenceOf = (callable: unknown): ActionReference => {
  const reference = (callable as Record<symbol, unknown> | undefined)?.[
    ACTION_REFERENCE
  ];
  if (!reference) {
    throw new RuntimeUsageError(
      "api.enqueue needs an action such as api.someAction or api.model.update"
    );
  }
  return reference as ActionReference;
};

/** Job action name for an action reference, and back. */
export const jobActionName = (reference: ActionReference): string =>
  reference.kind === "global"
    ? `global:${reference.actionName}`
    : `model:${reference.modelName}.${reference.actionName}`;

type WriteOptions = { select?: SelectTree | null; trigger?: Trigger };

const createModelManager = (scope: RuntimeScope, modelName: string) => {
  const executor = executorOf(scope);
  modelMetadata(scope.runtime.metadata, modelName);

  const reread = (id: unknown, options?: WriteOptions) =>
    findOne(executor, modelName, id, { select: options?.select });

  const callAction = (actionName: string, actionType: string) =>
    withReference(
      async (...callArguments: unknown[]) => {
        if (actionType === "create") {
          const [input, options] = callArguments as [RecordData, WriteOptions?];
          const record = await runModelAction(scope, modelName, actionName, {
            input,
            trigger: options?.trigger,
          });
          return reread(record.id, options);
        }
        const [id, second, third] = callArguments as [
          unknown,
          RecordData?,
          WriteOptions?,
        ];
        if (actionType === "delete") {
          await runModelAction(scope, modelName, actionName, {
            id,
            input: second,
            trigger: third?.trigger,
          });
          return undefined;
        }
        const record = await runModelAction(scope, modelName, actionName, {
          id,
          input: second,
          trigger: third?.trigger,
        });
        return reread(record.id, third);
      },
      { kind: "model", modelName, actionName }
    );

  const create = callAction("create", "create");
  const update = callAction("update", "update");
  const destroy = callAction("delete", "delete");

  const manager: Record<string, unknown> = {
    findMany: (options?: FindManyOptions) =>
      findMany(executor, modelName, options),
    findOne: (id: unknown, options?: FindOneOptions) =>
      findOne(executor, modelName, id, options),
    maybeFindOne: (id: unknown, options?: FindOneOptions) =>
      maybeFindOne(executor, modelName, id, options),
    findById: (id: unknown, options?: FindOneOptions) =>
      findOne(executor, modelName, id, options),
    maybeFindById: (id: unknown, options?: FindOneOptions) =>
      maybeFindOne(executor, modelName, id, options),
    findFirst: (options?: FindManyOptions) =>
      findFirst(executor, modelName, options),
    maybeFindFirst: (options?: FindManyOptions) =>
      maybeFindFirst(executor, modelName, options),
    create,
    update,
    delete: destroy,
    upsert: async (input: RecordData, options?: WriteOptions) => {
      const existing = await maybeFindOne(executor, modelName, input.id, {
        select: { id: true },
      });
      if (existing) {
        const { id, ...fields } = input;
        return update(id, fields, options);
      }
      return create(input, options);
    },
    bulkCreate: async (inputs: RecordData[], options?: WriteOptions) => {
      const created = [];
      for (const input of inputs) created.push(await create(input, options));
      return created;
    },
    bulkUpdate: async (inputs: RecordData[], options?: WriteOptions) => {
      const updated = [];
      for (const { id, ...fields } of inputs) {
        updated.push(await update(id, fields, options));
      }
      return updated;
    },
    bulkDelete: async (ids: unknown[]) => {
      for (const id of ids) await destroy(id);
    },
  };

  return new Proxy(manager, {
    get(target, property) {
      if (typeof property !== "string") return undefined;
      if (property in target) return target[property];
      if (hasModelAction(scope, modelName, property)) {
        const action = callAction(property, "custom");
        target[property] = action;
        return action;
      }
      return undefined;
    },
  });
};

const createInternalManager = (scope: RuntimeScope, modelName: string) => {
  const executor = executorOf(scope);
  modelMetadata(scope.runtime.metadata, modelName);
  const readAll = (id: unknown) => findOne(executor, modelName, id);

  // A model with a file field: the objects of deleted rows and of replaced
  // values are deleted with the write (cloudflare-bridge/worker/runtime/files.ts).
  const storedExecutor = storedValueExecutorOf(scope);
  const cleaningFiles = <Result>(
    ids: unknown[],
    write: () => Promise<Result>
  ): Promise<Result> =>
    withFileCleanup(
      scope.runtime.env,
      modelName,
      async () => {
        const keys: string[] = [];
        for (const id of ids) {
          keys.push(
            ...fileKeysOfRow(
              modelName,
              await maybeFindOne(storedExecutor, modelName, id)
            )
          );
        }
        return keys;
      },
      write
    );

  return {
    findMany: (options?: FindManyOptions) =>
      findMany(executor, modelName, options),
    findOne: (id: unknown, options?: FindOneOptions) =>
      findOne(executor, modelName, id, options),
    maybeFindOne: (id: unknown, options?: FindOneOptions) =>
      maybeFindOne(executor, modelName, id, options),
    findFirst: (options?: FindManyOptions) =>
      findFirst(executor, modelName, options),
    maybeFindFirst: (options?: FindManyOptions) =>
      maybeFindFirst(executor, modelName, options),
    create: async (input: RecordData) =>
      readAll(await insertRow(executor, modelName, input)),
    update: async (id: unknown, input: RecordData) => {
      const updated = await cleaningFiles([id], () =>
        updateRow(executor, modelName, id, input)
      );
      // One statement gave the row, unless it has a file value, whose `url`
      // is made by a read.
      return updated && fileKeysOfRow(modelName, updated).length === 0
        ? updated
        : readAll(id);
    },
    upsert: async (input: RecordData) =>
      readAll(
        await cleaningFiles([input.id], () =>
          upsertRow(executor, modelName, input)
        )
      ),
    delete: (id: unknown) =>
      cleaningFiles([id], () => deleteRow(executor, modelName, id)),
    // Bulk writes go to the database in batches (cloudflare-bridge/worker/runtime/write.ts):
    // a rate sheet or an import writes thousands of rows in one job.
    bulkCreate: async (inputs: RecordData[]) => {
      const ids = await insertRows(executor, modelName, inputs);
      return ids.map((id) => ({ id }));
    },
    deleteMany: async (options: { filter?: Filter | null } = {}) => {
      const ids = await findIdsMatching(executor, modelName, options.filter);
      await cleaningFiles(ids, () => deleteRows(executor, modelName, ids));
    },
  };
};

export type EnqueueOptions = {
  /** When the job may start: a date, or seconds from now. */
  startAt?: Date | string;
  // Accepted for compatibility; one queue serves every job for now.
  queue?: unknown;
  retries?: unknown;
  priority?: unknown;
  id?: string;
};

/** Build the api object for one request scope. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createApi(scope: RuntimeScope): any {
  const managers = new Map<string, unknown>();
  const internalManagers = new Map<string, unknown>();
  const globalActions = new Map<string, unknown>();

  const internal = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== "string") return undefined;
        if (!scope.runtime.metadata.has(property)) return undefined;
        let manager = internalManagers.get(property);
        if (!manager) {
          manager = createInternalManager(scope, property);
          internalManagers.set(property, manager);
        }
        return manager;
      },
    }
  );

  const enqueue = async (
    action: unknown,
    params: RecordData = {},
    options: EnqueueOptions = {}
  ) => {
    const reference = actionReferenceOf(action);
    const startAt = options.startAt ? new Date(options.startAt) : undefined;
    const delaySeconds = startAt
      ? Math.max(0, Math.ceil((startAt.getTime() - Date.now()) / 1000))
      : undefined;
    const { jobId } = await enqueueJob(
      scope.runtime.env,
      resolveEnvironmentName(scope.runtime.env, scope.request?.url),
      jobActionName(reference),
      params,
      { delaySeconds: delaySeconds || undefined }
    );
    return { id: jobId };
  };

  /** Raw GraphQL reads (cloudflare-bridge/worker/runtime/graphqlQuery.ts). */
  const query = (text: string, variables?: Record<string, unknown>) =>
    runGraphqlQuery(executorOf(scope), text, variables);

  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== "string") return undefined;
        if (property === "internal") return internal;
        if (property === "enqueue") return enqueue;
        if (property === "query") return query;

        if (scope.runtime.metadata.has(property)) {
          let manager = managers.get(property);
          if (!manager) {
            manager = createModelManager(scope, property);
            managers.set(property, manager);
          }
          return manager;
        }

        if (property in scope.runtime.registry.globalActions) {
          let action = globalActions.get(property);
          if (!action) {
            action = withReference(
              (params?: RecordData) =>
                runGlobalAction(scope, property, params ?? {}),
              { kind: "global", actionName: property }
            );
            globalActions.set(property, action);
          }
          return action;
        }

        return undefined;
      },
    }
  );
}
