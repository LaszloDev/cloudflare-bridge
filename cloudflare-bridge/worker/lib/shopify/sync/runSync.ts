// The sync from Shopify: reads what changed in a shop since a given time and
// writes it the way a webhook delivery is written. Two uses:
//   - a sync someone asks for, for chosen models and a chosen time
//     (`api.shopifySync.run`, as on the previous platform)
//   - the nightly reconciliation, which catches what a missed webhook left
//     behind
//
// A sync is a `shopifySync` record and a chain of queued jobs. Each job reads
// one page of one model, writes it, stores the running totals on the record
// and queues the next job. The record's state says where the sync stands:
// "running", "completed" or "errored".
//
// As a dry run a sync writes nothing and counts, per field, where Shopify's
// data differs from what is stored.
//
// What keeps a sync from losing work:
//   - a page Shopify does not answer is read again by a later job, after a
//     growing delay, before the sync is given up
//   - a create action that stored its record and then failed is noted on the
//     record (`summary.pendingCreates`) and run again
//   - the job the chain waits for is noted on the record (`summary.next`),
//     so a chain that lost its job can be taken up again

import { and, desc, eq, lt, ne, sql } from "drizzle-orm";

import {
  shopifyCredentials,
  shopifySync as shopifySyncTable,
} from "bridge-app/db/schema";
import { enqueueJob } from "../../../jobs/enqueue";
import {
  runModelAction,
  type ActionRegistry,
  type Trigger,
} from "../../../runtime/actions";
import type { ShopifyClientFactory } from "../../../runtime/connections";
import { maybeFindOne } from "../../../runtime/query";
import type { RecordData } from "../../../runtime/record";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../../runtime/runtime";
import {
  executorOf,
  runInScope,
  type RuntimeScope,
} from "../../../runtime/scope";
import { resolveEnvironmentName } from "../../environment";
import { reportError } from "../../sentry";
import { currentTrace } from "../../trace";
import { shopifyAppConfigOf } from "../shopifyApi";
import {
  applyRecord,
  newWorkBudget,
  WorkBudgetExceededError,
  type CreateJournal,
  type RecordOutcome,
} from "../webhooks/applyRecords";
import { failureKindOf, refusalReasonOf } from "./failureKind";
import { SYNC_SOURCES, syncSourceOf, type SyncPage } from "./sources";

export const SYNC_JOB_ACTION = "shopify:sync";
/** The nightly reconciliation, queued by the cron trigger. */
export const RECONCILE_JOB_ACTION = "shopify:reconcile";

export type SyncJobParams = {
  syncId: string;
  /** Index into the sync's models. */
  modelIndex: number;
  /** The page to read; absent for a model's first page. */
  cursor?: string;
  /** Entries of the page an earlier job already wrote. */
  entriesDone?: number;
  /** How often the entry at `entriesDone` was continued in a new job. */
  continuations?: number;
  /**
   * How often this read (the page, or the entry at `entriesDone`) failed
   * and was queued again.
   */
  readAttempts?: number;
  /**
   * The sync's step this job is: only the job whose step the record expects
   * does work, so a job the queue delivers twice starts no second chain.
   */
  step: number;
};

/** Running totals of one model in a sync. */
export type SyncModelSummary = {
  /** Records by what the sync did with them. */
  actions: Record<string, number>;
  /** Dry run: how many records differ in a field, by `<model>.<field>`. */
  differences?: Record<string, number>;
};

/** The job a sync's chain continues with, without the sync and the step. */
export type NextSyncJob = Omit<SyncJobParams, "syncId" | "step">;

/** A create action that stored its record and then failed. */
export type PendingCreate = {
  model: string;
  id: string;
  /** How often the create action ran and failed. */
  attempts: number;
  /** Why it failed the last time. */
  message: string;
};

/** The action that ends a sync, and what it stores on the record. */
export type PendingFinish = {
  action: "complete" | "error";
  input: RecordData;
};

export type SyncSummary = {
  /** The step the next job of the chain must carry. */
  step: number;
  dryRun: boolean;
  models: Record<string, SyncModelSummary>;
  /** The first records that could not be written. */
  failures: { model: string; id: string | undefined; message: string }[];
  failureCount: number;
  /** How often a read of Shopify failed and was queued again. */
  retries?: number;
  /**
   * Create actions that stored their record and then failed. Each is run
   * again on the stored record before the sync completes; what a sync that
   * did not complete leaves here, the shop's next sync takes over.
   */
  pendingCreates?: PendingCreate[];
  /** The job that carries `step`: queued again when the chain lost it. */
  next?: NextSyncJob;
  /**
   * The action that ends the sync, noted before it runs: run again when it
   * failed, so that a sync whose work is done does not stay `running`.
   */
  finish?: PendingFinish;
  /** How often the chain was taken up again after it had lost its job. */
  resumes?: number;
  /** True for a sync the nightly reconciliation started. */
  reconciliation?: boolean;
};

/** Failures kept on the record; the rest is only counted. */
const FAILURES_KEPT = 20;
const MESSAGE_LIMIT = 300;

/**
 * Seconds a failed read waits before each further try; after the last the
 * sync is errored. Shopify's client has made its own tries, seconds apart,
 * before a read counts as failed, so these cover an outage of up to two
 * hours.
 */
export const READ_RETRY_DELAY_SECONDS = [60, 300, 900, 1800, 3600] as const;

/** Runs of one create action before it counts as a failure. */
export const MAXIMUM_CREATE_ATTEMPTS = 3;
/** Pending creates kept on the record; a failed create beyond is a failure. */
const PENDING_CREATES_KEPT = 50;
/** Pending creates one job runs again: each is a whole action. */
const PENDING_CREATES_PER_JOB = 10;
/** Seconds before a create that failed once, respectively twice, runs again. */
const PENDING_CREATE_DELAY_SECONDS = [60, 300] as const;

const stateOf = (record: RecordData): string | undefined =>
  (record.state as { created?: string } | null)?.created;

const emptySummary = (dryRun: boolean): SyncSummary => ({
  step: 0,
  dryRun,
  models: {},
  failures: [],
  failureCount: 0,
  retries: 0,
  pendingCreates: [],
});

const isWrite = (outcome: RecordOutcome): boolean =>
  outcome.action === "create" ||
  outcome.action === "update" ||
  outcome.action === "delete";

const countOutcomes = (
  summary: SyncSummary,
  syncedModel: string,
  outcomes: RecordOutcome[]
): void => {
  const modelSummary = (summary.models[syncedModel] ??= { actions: {} });
  for (const outcome of outcomes) {
    const key = `${outcome.model} ${outcome.action}`;
    modelSummary.actions[key] = (modelSummary.actions[key] ?? 0) + 1;
    for (const fieldName of Object.keys(outcome.differences ?? {})) {
      const differences = (modelSummary.differences ??= {});
      const differenceKey = `${outcome.model}.${fieldName}`;
      differences[differenceKey] = (differences[differenceKey] ?? 0) + 1;
    }
  }
};

/** The first line of an error, without the row values a database adds. */
const messageOf = (error: unknown): string => {
  const cause = (error as { cause?: unknown }).cause;
  const message =
    cause instanceof Error
      ? cause.message
      : error instanceof Error
        ? error.message.split("\n")[0]!
        : String(error);
  return message.slice(0, MESSAGE_LIMIT);
};

/** The models a sync covers: the ones asked for, or every source. */
export const modelsOfSync = (sync: RecordData): string[] => {
  const asked = Array.isArray(sync.models)
    ? sync.models.filter((model): model is string => typeof model === "string")
    : [];
  const known = SYNC_SOURCES.map((source) => source.model);
  return asked.length > 0
    ? known.filter((model) => asked.includes(model))
    : known;
};

const enqueueSyncJob = (
  env: Env,
  params: SyncJobParams,
  options: { delaySeconds?: number } = {}
) =>
  enqueueJob(
    env,
    resolveEnvironmentName(env),
    SYNC_JOB_ACTION,
    params,
    options
  );

/** Queue the first job of a sync that was just stored. */
export async function startSync(scope: RuntimeScope, sync: RecordData) {
  await enqueueSyncJob(scope.runtime.env, {
    syncId: String(sync.id),
    modelIndex: 0,
    step: 0,
  });
}

/**
 * Continuations of one entry before it counts as failed: an entry whose
 * records never compare equal to what was just written would otherwise be
 * continued forever. Enough for a collection of 30,000 products.
 */
const MAXIMUM_CONTINUATIONS = 200;

/**
 * Store the running totals and move the sync on to its next step. False when
 * the record no longer expects this job's step: another delivery of the job
 * moved it on already, and this one must queue nothing.
 */
const advance = async (
  scope: RuntimeScope,
  syncId: string,
  step: number,
  summary: SyncSummary
): Promise<boolean> => {
  const moved = await scope.runtime.database
    .update(shopifySyncTable)
    .set({ summary: { ...summary, step: step + 1 }, updatedAt: new Date() })
    .where(
      and(
        eq(shopifySyncTable.id, syncId),
        // A record stored without a summary is at step 0.
        sql`coalesce(json_extract(${shopifySyncTable.summary}, '$.step'), 0) = ${step}`,
        sql`json_extract(${shopifySyncTable.state}, '$.created') = 'running'`
      )
    )
    .returning({ id: shopifySyncTable.id });
  return moved.length > 0;
};

/**
 * Count a record that could not be written. One record that cannot be
 * written does not stop the sync.
 */
const recordFailure = (
  summary: SyncSummary,
  syncId: string,
  model: string,
  id: string | undefined,
  error: unknown
): void => {
  summary.failureCount += 1;
  // As many reports as failures kept: a fault in every record of a
  // sync must not send an event per record.
  if (summary.failures.length < FAILURES_KEPT) {
    reportError(error, {
      source: "sync",
      tags: { syncId, model, recordId: id },
    });
    summary.failures.push({ model, id, message: messageOf(error) });
  }
};

const isSamePendingCreate = (
  pendingCreate: PendingCreate,
  model: string,
  id: string
): boolean => pendingCreate.model === model && pendingCreate.id === id;

/**
 * Note that a create action failed on a stored record. `pending`: it will
 * run again. `failed`: it ran as often as it may and is now listed among the
 * failures. `full`: the record keeps no more pending creates.
 */
const noteFailedCreate = (
  summary: SyncSummary,
  syncId: string,
  model: string,
  id: string,
  error: unknown
): "pending" | "failed" | "full" => {
  const pendingCreates = (summary.pendingCreates ??= []);
  const noted = pendingCreates.find((pendingCreate) =>
    isSamePendingCreate(pendingCreate, model, id)
  );
  const attempts = (noted?.attempts ?? 0) + 1;
  if (attempts >= MAXIMUM_CREATE_ATTEMPTS) {
    summary.pendingCreates = pendingCreates.filter(
      (pendingCreate) => pendingCreate !== noted
    );
    recordFailure(
      summary,
      syncId,
      model,
      id,
      new Error(
        `The create action failed ${attempts} times on the stored record: ${messageOf(error)}`
      )
    );
    return "failed";
  }
  if (noted) {
    noted.attempts = attempts;
    noted.message = messageOf(error);
    return "pending";
  }
  if (pendingCreates.length >= PENDING_CREATES_KEPT) return "full";
  pendingCreates.push({ model, id, attempts, message: messageOf(error) });
  return "pending";
};

/**
 * Store a sync's pending creates at once: a create that failed must be on
 * the record even when the job that saw it fail does not reach its end.
 *
 * With `step`, only while the sync is running and at that step, as `advance`
 * does: a job the sync has moved past (a duplicate delivery) must not put
 * its own list over the one the sync's current job keeps. False when nothing
 * was stored for that reason. Without `step` the record is a sync that has
 * ended, which no job writes any more.
 */
const storePendingCreates = async (
  scope: RuntimeScope,
  syncId: string,
  pendingCreates: PendingCreate[],
  step?: number
): Promise<boolean> => {
  const stored = await scope.runtime.database
    .update(shopifySyncTable)
    .set({
      summary: sql`json_set(coalesce(${shopifySyncTable.summary}, '{}'), '$.pendingCreates', json(${JSON.stringify(pendingCreates)}))`,
    })
    .where(
      step === undefined
        ? eq(shopifySyncTable.id, syncId)
        : and(
            eq(shopifySyncTable.id, syncId),
            sql`coalesce(json_extract(${shopifySyncTable.summary}, '$.step'), 0) = ${step}`,
            sql`json_extract(${shopifySyncTable.state}, '$.created') = 'running'`
          )
    )
    .returning({ id: shopifySyncTable.id });
  return stored.length > 0;
};

const pendingCreateKeyOf = (pendingCreate: PendingCreate): string =>
  `${pendingCreate.model}:${pendingCreate.id}`;

/**
 * Take into `summary` the pending creates another job at the same step
 * noted on the record since this job read it (the queue delivered the job
 * twice, and both run). `knownKeys` are the ones this job read or noted
 * itself: one of them that is no longer in `summary` was removed here and
 * stays removed. Called before this job writes the list, so that the write
 * does not drop what the other job noted.
 */
const mergeStoredPendingCreates = async (
  scope: RuntimeScope,
  syncId: string,
  summary: SyncSummary,
  knownKeys: Set<string>
): Promise<void> => {
  const [stored] = await scope.runtime.database
    .select({ summary: shopifySyncTable.summary })
    .from(shopifySyncTable)
    .where(eq(shopifySyncTable.id, syncId));
  const storedCreates =
    (stored?.summary as SyncSummary | null)?.pendingCreates ?? [];
  const pendingCreates = (summary.pendingCreates ??= []);
  for (const storedCreate of storedCreates) {
    const key = pendingCreateKeyOf(storedCreate);
    if (knownKeys.has(key)) continue;
    knownKeys.add(key);
    pendingCreates.push(storedCreate);
  }
};

/**
 * The journal of a sync's create actions (applyRecords.ts). A create that
 * stored its record and then failed is noted on the sync record, and the
 * write goes on. A noted create runs again when the sync meets the record
 * again, and before the sync completes (`runPendingCreates`).
 */
const createJournalOf = (
  scope: RuntimeScope,
  syncId: string,
  /** The step of the job that writes: the record must still be at it. */
  step: number,
  summary: SyncSummary,
  knownKeys: Set<string>
): CreateJournal => {
  const store = async (): Promise<boolean> => {
    await mergeStoredPendingCreates(scope, syncId, summary, knownKeys);
    return storePendingCreates(
      scope,
      syncId,
      summary.pendingCreates ?? [],
      step
    );
  };
  const partsOf = (key: string) => {
    const separator = key.indexOf(":");
    return { model: key.slice(0, separator), id: key.slice(separator + 1) };
  };
  const isPending = (key: string): boolean => {
    const { model, id } = partsOf(key);
    return (summary.pendingCreates ?? []).some((pendingCreate) =>
      isSamePendingCreate(pendingCreate, model, id)
    );
  };
  return {
    has: isPending,
    // Nothing is noted before a create runs: a sync creates thousands of
    // records, and a statement per record is more than an invocation may
    // spend. A create is noted when it fails.
    add: async () => {},
    remove: async (key) => {
      if (!isPending(key)) return;
      const { model, id } = partsOf(key);
      summary.pendingCreates = (summary.pendingCreates ?? []).filter(
        (pendingCreate) => !isSamePendingCreate(pendingCreate, model, id)
      );
      // Not stored when the sync has moved past this job: the job that
      // has the sync now keeps the list.
      await store();
    },
    defer: async (key, error) => {
      const { model, id } = partsOf(key);
      // A create that failed before it stored the record is a record that
      // could not be written.
      const stored = await maybeFindOne(executorOf(scope), model, id, {
        select: { id: true },
      });
      if (!stored) return false;
      if (noteFailedCreate(summary, syncId, model, id, error) === "full") {
        return false;
      }
      knownKeys.add(key);
      // The sync has moved past this job (a duplicate delivery): nothing is
      // noted, and the failure is the job's own to throw.
      return store();
    },
  };
};

/**
 * Take over the pending creates of the shop's earlier syncs that ended
 * without running them (errored or aborted), so that this sync does.
 */
const adoptPendingCreates = async (
  scope: RuntimeScope,
  sync: RecordData,
  summary: SyncSummary,
  step: number
): Promise<void> => {
  const syncId = String(sync.id);
  const database = scope.runtime.database;
  const earlierSyncs = await database
    .select({ id: shopifySyncTable.id, summary: shopifySyncTable.summary })
    .from(shopifySyncTable)
    .where(
      and(
        eq(shopifySyncTable.shopId, String(sync.shopId)),
        ne(shopifySyncTable.id, syncId),
        sql`json_extract(${shopifySyncTable.state}, '$.created') <> 'running'`,
        sql`json_array_length(${shopifySyncTable.summary}, '$.pendingCreates') > 0`
      )
    );
  if (earlierSyncs.length === 0) return;

  const pendingCreates = (summary.pendingCreates ??= []);
  const leftBySync = new Map<string, PendingCreate[]>();
  for (const earlierSync of earlierSyncs) {
    const left: PendingCreate[] = [];
    for (const pendingCreate of (earlierSync.summary as SyncSummary)
      .pendingCreates ?? []) {
      const noted = pendingCreates.find((candidate) =>
        isSamePendingCreate(candidate, pendingCreate.model, pendingCreate.id)
      );
      if (noted) {
        noted.attempts = Math.max(noted.attempts, pendingCreate.attempts);
      } else if (pendingCreates.length < PENDING_CREATES_KEPT) {
        pendingCreates.push(pendingCreate);
      } else {
        left.push(pendingCreate);
      }
    }
    leftBySync.set(earlierSync.id, left);
  }
  // On this record first: between the two statements a create is noted
  // twice, never nowhere.
  // Not from a job this sync has moved past: the earlier syncs keep theirs.
  if (!(await storePendingCreates(scope, syncId, pendingCreates, step))) {
    return;
  }
  for (const [earlierSyncId, left] of leftBySync) {
    await storePendingCreates(scope, earlierSyncId, left);
  }
};

/**
 * Run pending create actions again, each on its stored record, so that its
 * `onSuccess` completes. The ones that ran least often come first.
 */
const runPendingCreates = async (
  scope: RuntimeScope,
  syncId: string,
  summary: SyncSummary,
  trigger: Trigger
): Promise<void> => {
  const dueCreates = [...(summary.pendingCreates ?? [])]
    .sort((left, right) => left.attempts - right.attempts)
    .slice(0, PENDING_CREATES_PER_JOB);
  for (const dueCreate of dueCreates) {
    const { model, id } = dueCreate;
    try {
      // Without a stored record the action would create an empty one.
      const stored = await maybeFindOne(executorOf(scope), model, id, {
        select: { id: true },
      });
      if (stored) {
        // No input: the record holds what the first run stored.
        await runModelAction(scope, model, "create", {
          input: {},
          trigger,
          newRecordId: id,
          resumeCreate: true,
        });
      }
      summary.pendingCreates = (summary.pendingCreates ?? []).filter(
        (pendingCreate) => !isSamePendingCreate(pendingCreate, model, id)
      );
    } catch (error) {
      noteFailedCreate(summary, syncId, model, id, error);
    }
  }
};

/** Run the action that ends a sync, as noted on its record. */
const runFinish = async (
  scope: RuntimeScope,
  syncId: string,
  finish: PendingFinish,
  trigger: Trigger
): Promise<{ status: string }> => {
  await runModelAction(scope, "shopifySync", finish.action, {
    id: syncId,
    input: finish.input,
    trigger,
  });
  return { status: finish.action === "complete" ? "completed" : "errored" };
};

async function processInScope(
  scope: RuntimeScope,
  params: SyncJobParams
): Promise<{ status: string }> {
  const env = scope.runtime.env;
  const sync = await maybeFindOne(
    executorOf(scope),
    "shopifySync",
    params.syncId
  );
  if (!sync) throw new Error(`Sync ${params.syncId} is not stored`);
  // Aborted, or finished by an earlier delivery of this job.
  if (stateOf(sync) !== "running") return { status: stateOf(sync) ?? "none" };

  const shopId = String(sync.shopId);
  const dryRun = (sync.summary as SyncSummary | null)?.dryRun === true;
  const summary = (sync.summary as SyncSummary | null) ?? emptySummary(dryRun);
  const nextStep = params.step + 1;
  const models = modelsOfSync(sync);
  const trigger: Trigger = {
    type: "shopify_sync",
    shopId,
    syncId: params.syncId,
    syncSince: sync.syncSince ?? null,
    models,
    force: sync.force === true,
  };
  if ((summary.step ?? 0) !== params.step) {
    // This job moved the sync to its last step and then failed in the
    // action that ends it: the queue delivers the job again, and the action
    // runs again.
    if (summary.step === nextStep && summary.finish && !summary.next) {
      return runFinish(scope, params.syncId, summary.finish, trigger);
    }
    // A job the queue delivered again after the sync moved on.
    return { status: "duplicate" };
  }
  // The pending creates this job knows of: the ones it read, and the ones
  // it notes itself (mergeStoredPendingCreates).
  const knownCreateKeys = new Set(
    (summary.pendingCreates ?? []).map(pendingCreateKeyOf)
  );
  /** `advance`, keeping what a duplicate of this job noted meanwhile. */
  const advanceStep = async (): Promise<boolean> => {
    if (!dryRun) {
      await mergeStoredPendingCreates(
        scope,
        params.syncId,
        summary,
        knownCreateKeys
      );
    }
    return advance(scope, params.syncId, params.step, summary);
  };

  const finish = async (
    actionName: "complete" | "error",
    input: RecordData
  ): Promise<{ status: string }> => {
    delete summary.next;
    // Noted with the step, before the action runs: should the action fail,
    // the record says how the sync ends, and the action runs again.
    summary.finish = { action: actionName, input };
    // Not when the sync was aborted meanwhile, or finished by a duplicate.
    if (!(await advanceStep())) return { status: "duplicate" };
    return runFinish(scope, params.syncId, summary.finish, trigger);
  };

  /**
   * Store the running totals and queue the sync's next job. Queues nothing
   * when the sync was aborted meanwhile or a duplicate of this job moved it
   * on. The job is noted on the record first, so that it can be queued again
   * should the queue lose it.
   */
  const moveOn = async (
    next: NextSyncJob,
    options: { delaySeconds?: number } = {}
  ): Promise<void> => {
    summary.next = next;
    if (await advanceStep()) {
      await enqueueSyncJob(
        env,
        { syncId: params.syncId, ...next, step: nextStep },
        options
      );
    }
  };

  /**
   * Read again in a later job what Shopify did not answer. False when the
   * read was tried as often as it may be.
   */
  const retryRead = async (
    readAttempts: number,
    next: NextSyncJob
  ): Promise<boolean> => {
    const delaySeconds = READ_RETRY_DELAY_SECONDS[readAttempts];
    if (delaySeconds === undefined) return false;
    summary.retries = (summary.retries ?? 0) + 1;
    await moveOn({ ...next, readAttempts: readAttempts + 1 }, { delaySeconds });
    return true;
  };

  if (params.step === 0 && !dryRun) {
    await adoptPendingCreates(scope, sync, summary, params.step);
    for (const pendingCreate of summary.pendingCreates ?? []) {
      knownCreateKeys.add(pendingCreateKeyOf(pendingCreate));
    }
  }

  const modelName = models[params.modelIndex];
  if (modelName === undefined) {
    // Every model is read. Create actions that failed on a stored record
    // run again before the sync completes, until each succeeded or ran as
    // often as it may.
    if (!dryRun && (summary.pendingCreates ?? []).length > 0) {
      await scope.connections.shopify.setCurrentShop(shopId);
      await runPendingCreates(scope, params.syncId, summary, trigger);
      const pendingCreates = summary.pendingCreates ?? [];
      if (pendingCreates.length > 0) {
        const fewestAttempts = Math.min(
          ...pendingCreates.map((pendingCreate) => pendingCreate.attempts)
        );
        await moveOn(
          { modelIndex: params.modelIndex },
          {
            delaySeconds:
              PENDING_CREATE_DELAY_SECONDS[fewestAttempts - 1] ??
              PENDING_CREATE_DELAY_SECONDS[0],
          }
        );
        return { status: "running" };
      }
    }
    return finish("complete", { state: { created: "completed" } });
  }
  const source = syncSourceOf(modelName)!;

  let page: SyncPage;
  try {
    await scope.connections.shopify.setCurrentShop(shopId);
    page = await source.readPage(
      scope,
      shopId,
      sync.syncSince instanceof Date ? sync.syncSince : undefined,
      params.cursor
    );
  } catch (error) {
    // The page could not be read. A refusal ends the sync; anything else
    // (no answer, HTTP 429 or 5xx, a timeout) may pass, and the same job is
    // queued again with a delay.
    const readAttempts = params.readAttempts ?? 0;
    if (
      failureKindOf(error) !== "permanent" &&
      (await retryRead(readAttempts, {
        modelIndex: params.modelIndex,
        cursor: params.cursor,
        entriesDone: params.entriesDone,
        continuations: params.continuations,
      }))
    ) {
      return { status: "retrying" };
    }
    reportError(error, {
      source: "sync",
      tags: { syncId: params.syncId, model: modelName },
    });
    const refusalReason = refusalReasonOf(error);
    return finish("error", {
      state: { created: "errored" },
      errorMessage:
        `${modelName}: ` +
        (refusalReason ? `${refusalReason}. ` : "") +
        messageOf(error) +
        (readAttempts > 0 ? ` (read again ${readAttempts} times)` : ""),
    });
  }

  const creates = dryRun
    ? undefined
    : createJournalOf(
        scope,
        params.syncId,
        params.step,
        summary,
        knownCreateKeys
      );
  const budget = newWorkBudget();
  for (
    let entryIndex = params.entriesDone ?? 0;
    entryIndex < page.entries.length;
    entryIndex += 1
  ) {
    const isEntryOfParams = entryIndex === params.entriesDone;
    // An entry an earlier job began: what that job wrote is counted
    // already and is found unchanged now.
    const continued = isEntryOfParams && (params.continuations ?? 0) > 0;
    let modelOfEntry = modelName;
    let idOfEntry: string | undefined;
    let entryIsRead = false;
    try {
      const records = await page.entries[entryIndex]!();
      entryIsRead = true;
      for (const record of records) {
        modelOfEntry = record.model;
        idOfEntry = record.id;
        const outcomes = await applyRecord(scope, record, {
          trigger,
          dryRun,
          creates,
          skipUnchangedRoot: sync.force !== true,
          budget,
        });
        countOutcomes(
          summary,
          modelName,
          continued ? outcomes.filter(isWrite) : outcomes
        );
      }
    } catch (error) {
      if (error instanceof WorkBudgetExceededError) {
        // The rest of the page, this entry included, in a new job. What
        // this job wrote of the entry is found unchanged there.
        countOutcomes(summary, modelName, error.outcomes.filter(isWrite));
        const continuations = isEntryOfParams
          ? (params.continuations ?? 0) + 1
          : 1;
        if (continuations <= MAXIMUM_CONTINUATIONS) {
          await moveOn({
            modelIndex: params.modelIndex,
            cursor: params.cursor,
            entriesDone: entryIndex,
            continuations,
          });
          return { status: "continued" };
        }
        error = new Error(
          `Not written after ${MAXIMUM_CONTINUATIONS} continuations`
        );
      } else if (
        // What the entry needs beyond the page (an order's transactions)
        // was not answered: the rest of the page, this entry included, in a
        // later job. Nothing of the entry is written yet.
        !entryIsRead &&
        failureKindOf(error) === "transient" &&
        (await retryRead(isEntryOfParams ? (params.readAttempts ?? 0) : 0, {
          modelIndex: params.modelIndex,
          cursor: params.cursor,
          entriesDone: entryIndex,
          continuations: isEntryOfParams ? params.continuations : undefined,
        }))
      ) {
        return { status: "retrying" };
      }
      recordFailure(summary, params.syncId, modelOfEntry, idOfEntry, error);
    }
  }

  await moveOn(
    page.nextCursor === undefined
      ? { modelIndex: params.modelIndex + 1 }
      : { modelIndex: params.modelIndex, cursor: page.nextCursor }
  );
  return { status: "running" };
}

/** For tests: the actions and the Shopify client a sync job runs with. */
export type SyncJobOptions = {
  registry?: ActionRegistry;
  shopifyClientFactory?: ShopifyClientFactory;
};

/** The queued job: one page of one model of a sync. */
export async function processSyncJob(
  env: Env,
  params: Record<string, unknown>,
  options: SyncJobOptions = {}
): Promise<{ status: string }> {
  const runtime = createRuntime(env, {
    registry: options.registry ?? actionRegistry,
    shopifyClientFactory: options.shopifyClientFactory,
  });
  const scope = createScope(runtime);
  const numberOf = (value: unknown): number | undefined =>
    typeof value === "number" ? value : undefined;
  return runInScope(scope, () =>
    processInScope(scope, {
      syncId: String(params.syncId),
      modelIndex: Number(params.modelIndex ?? 0),
      cursor: typeof params.cursor === "string" ? params.cursor : undefined,
      entriesDone: numberOf(params.entriesDone),
      continuations: numberOf(params.continuations),
      readAttempts: numberOf(params.readAttempts),
      step: Number(params.step ?? 0),
    })
  );
}

export type SyncRequest = {
  shopId: string;
  /** Read what changed since this time; everything when absent. */
  syncSince?: Date;
  /** Models to sync; every source when absent or empty. */
  models?: string[];
  /** Run the update action of records that did not change, too. */
  force?: boolean;
  /** Write nothing; count where Shopify's data differs from the stored. */
  dryRun?: boolean;
  /** True for a sync the nightly reconciliation starts. */
  reconciliation?: boolean;
};

/** Start a sync for one shop. Resolves with the `shopifySync` record. */
export async function requestSync(
  scope: RuntimeScope,
  request: SyncRequest
): Promise<RecordData> {
  const shop = await maybeFindOne(
    executorOf(scope),
    "shopifyShop",
    request.shopId,
    { select: { id: true, myshopifyDomain: true } }
  );
  if (!shop) throw new Error(`Shop ${request.shopId} is not stored`);
  return runModelAction(scope, "shopifySync", "run", {
    input: {
      shopId: request.shopId,
      domain: shop.myshopifyDomain,
      syncSince: request.syncSince ?? null,
      models: request.models ?? [],
      force: request.force === true,
      summary: {
        ...emptySummary(request.dryRun === true),
        ...(request.reconciliation ? { reconciliation: true } : {}),
      },
      traceId: currentTrace()?.traceId ?? null,
    },
    trigger: { type: "api" },
  });
}

const HOUR_MILLISECONDS = 60 * 60 * 1000;

/**
 * How far back the nightly reconciliation reads: a day, and an hour more so
 * that two runs overlap.
 */
const RECONCILIATION_HOURS = 25;
/** How much a reconciliation reads again of what the one before it read. */
const RECONCILIATION_OVERLAP_HOURS = 1;
/**
 * The farthest a reconciliation reads back when the runs before it did not
 * complete. What is older than that is for a sync someone asks for.
 */
const RECONCILIATION_MAXIMUM_HOURS = 7 * 24;

/**
 * The time a shop's reconciliation reads from: the last day, or, when the
 * shop's last completed reconciliation is older than that (a night's run was
 * missed or did not complete), the start of that one.
 */
export async function reconciliationSinceOf(
  scope: RuntimeScope,
  shopId: string,
  nowMilliseconds: number = Date.now()
): Promise<Date> {
  const [lastCompleted] = await scope.runtime.database
    .select({ createdAt: shopifySyncTable.createdAt })
    .from(shopifySyncTable)
    .where(
      and(
        eq(shopifySyncTable.shopId, shopId),
        sql`json_extract(${shopifySyncTable.state}, '$.created') = 'completed'`,
        sql`json_extract(${shopifySyncTable.summary}, '$.reconciliation') = 1`,
        sql`coalesce(json_extract(${shopifySyncTable.summary}, '$.dryRun'), 0) = 0`
      )
    )
    .orderBy(desc(shopifySyncTable.createdAt))
    .limit(1);
  const lastDay = nowMilliseconds - RECONCILIATION_HOURS * HOUR_MILLISECONDS;
  const sinceLastCompleted = lastCompleted?.createdAt
    ? lastCompleted.createdAt.getTime() -
      RECONCILIATION_OVERLAP_HOURS * HOUR_MILLISECONDS
    : lastDay;
  return new Date(
    Math.max(
      Math.min(lastDay, sinceLastCompleted),
      nowMilliseconds - RECONCILIATION_MAXIMUM_HOURS * HOUR_MILLISECONDS
    )
  );
}

/**
 * A running sync whose record did not change for this long has lost its job
 * (the queue gave the job up, or it was never queued). Longer than the
 * longest wait between two jobs of a sync, the queue's own retries included.
 */
const STALLED_AFTER_MILLISECONDS = 3 * HOUR_MILLISECONDS;
/** How often a sync's chain is taken up again before the sync is errored. */
const MAXIMUM_RESUMES = 3;

/**
 * Take up the shop's syncs that are `running` and have lost their job: the
 * job noted on the record is queued again, or, for a sync whose work is done,
 * the action that ends it is run. A sync that was taken up as often as it may
 * be, or names neither, is marked errored, so that no sync stays `running`
 * for good.
 */
export async function resumeStalledSyncs(
  scope: RuntimeScope,
  shopId: string,
  nowMilliseconds: number = Date.now()
): Promise<{ resumed: string[]; finished: string[]; errored: string[] }> {
  const database = scope.runtime.database;
  const stalledSyncs = await database
    .select({
      id: shopifySyncTable.id,
      summary: shopifySyncTable.summary,
      updatedAt: shopifySyncTable.updatedAt,
    })
    .from(shopifySyncTable)
    .where(
      and(
        eq(shopifySyncTable.shopId, shopId),
        sql`json_extract(${shopifySyncTable.state}, '$.created') = 'running'`,
        lt(
          shopifySyncTable.updatedAt,
          new Date(nowMilliseconds - STALLED_AFTER_MILLISECONDS)
        )
      )
    );

  const resumed: string[] = [];
  const finished: string[] = [];
  const errored: string[] = [];
  for (const stalledSync of stalledSyncs) {
    const summary = stalledSync.summary as SyncSummary | null;
    const step = summary?.step ?? 0;
    const resumes = summary?.resumes ?? 0;
    // A sync that never ran a job waits for its first.
    const next: NextSyncJob | undefined =
      summary?.next ?? (step === 0 ? { modelIndex: 0 } : undefined);
    // Only one run takes a sync up: the one that finds the record as read.
    const claimed = await database
      .update(shopifySyncTable)
      .set({
        summary: sql`json_set(coalesce(${shopifySyncTable.summary}, '{}'), '$.resumes', ${resumes + 1})`,
        updatedAt: new Date(nowMilliseconds),
      })
      .where(
        and(
          eq(shopifySyncTable.id, stalledSync.id),
          sql`json_extract(${shopifySyncTable.state}, '$.created') = 'running'`,
          sql`coalesce(json_extract(${shopifySyncTable.summary}, '$.step'), 0) = ${step}`,
          sql`coalesce(json_extract(${shopifySyncTable.summary}, '$.resumes'), 0) = ${resumes}`
        )
      )
      .returning({ id: shopifySyncTable.id });
    if (claimed.length === 0) continue;

    const trigger: Trigger = {
      type: "shopify_sync",
      shopId,
      syncId: stalledSync.id,
    };
    // The sync's work is done; the action that ends it failed.
    if (summary?.finish && !summary.next && resumes < MAXIMUM_RESUMES) {
      await runFinish(scope, stalledSync.id, summary.finish, trigger);
      finished.push(stalledSync.id);
      continue;
    }
    if (next && resumes < MAXIMUM_RESUMES) {
      await enqueueSyncJob(scope.runtime.env, {
        syncId: stalledSync.id,
        ...next,
        step,
      });
      resumed.push(stalledSync.id);
      continue;
    }
    await runModelAction(scope, "shopifySync", "error", {
      id: stalledSync.id,
      input: {
        state: { created: "errored" },
        errorMessage: next
          ? `The sync lost its job ${resumes + 1} times and was given up`
          : "The sync lost its job and does not say which to queue again",
      },
      trigger,
    });
    errored.push(stalledSync.id);
  }
  return { resumed, finished, errored };
}

export type ReconciliationResult = {
  /** The syncs started, one per shop. */
  syncIds: string[];
  /** Earlier syncs that had lost their job and were queued again. */
  resumedSyncIds: string[];
  /** Shops for which no sync could be started. */
  failures: { shopId: string; message: string }[];
};

/**
 * The nightly reconciliation: for every shop that has this app installed,
 * sync all models for the last day. A webhook Shopify did not deliver, or
 * one that failed here for good, is caught by it. A shop whose sync cannot
 * be started does not keep the other shops from theirs.
 */
export async function reconcileAllShops(
  env: Env,
  options: { dryRun?: boolean } = {}
): Promise<ReconciliationResult> {
  const result: ReconciliationResult = {
    syncIds: [],
    resumedSyncIds: [],
    failures: [],
  };
  const appConfig = shopifyAppConfigOf(env);
  if (!appConfig) return result;
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime);
  return runInScope(scope, async () => {
    const shopIds = await installedShopIds(scope, appConfig.apiKey);
    for (const shopId of shopIds) {
      try {
        const { resumed } = await resumeStalledSyncs(scope, shopId);
        result.resumedSyncIds.push(...resumed);
      } catch (error) {
        // The shop still gets its sync of this night.
        reportError(error, { source: "sync", tags: { shopId } });
      }
      try {
        const sync = await requestSync(scope, {
          shopId,
          syncSince: await reconciliationSinceOf(scope, shopId),
          dryRun: options.dryRun,
          reconciliation: true,
        });
        result.syncIds.push(String(sync.id));
      } catch (error) {
        reportError(error, { source: "sync", tags: { shopId } });
        result.failures.push({ shopId, message: messageOf(error) });
      }
    }
    return result;
  });
}

/** The shops that authorized this environment's Shopify app. */
export async function installedShopIds(
  scope: RuntimeScope,
  apiKey: string
): Promise<string[]> {
  const rows = await scope.runtime.database
    .select({ shopId: shopifyCredentials.shopId })
    .from(shopifyCredentials)
    .where(eq(shopifyCredentials.apiKey, apiKey));
  return rows.map((row) => String(row.shopId));
}
