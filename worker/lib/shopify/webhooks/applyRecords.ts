// Writes mapped records through the models' own actions, the way the previous
// platform's Shopify connector did: `create` for a record that is new,
// `update` for one that exists, `delete` for a child Shopify no longer lists.
// The action files (`api/models/<model>/actions`) therefore run for webhook
// changes as before, with `trigger.type` "shopify_webhook".
//
// In a dry run nothing is written; the outcome lists, per record, the fields
// whose mapped value differs from the stored one.

import { runModelAction, type Trigger } from "../../../runtime/actions";
import { RecordNotFoundError } from "../../../runtime/errors";
import { modelMetadata } from "../../../runtime/metadata";
import {
  findIdsMatching,
  findMany,
  maybeFindOne,
} from "../../../runtime/query";
import type { RecordData } from "../../../runtime/record";
import { executorOf, type RuntimeScope } from "../../../runtime/scope";
import { normalizeInput } from "../../../runtime/write";
import type { ShopifyResource } from "../catalog";
import type { MappedChildren, MappedRecord } from "./mapPayload";

export type RecordAction =
  | "create"
  | "update"
  | "delete"
  | "unchanged"
  | "stale";

export type FieldDifference = { stored: unknown; mapped: unknown };

export type RecordOutcome = {
  model: string;
  /** Undefined for a record that would get a new id of our own. */
  id: string | undefined;
  action: RecordAction;
  /** Dry run only: fields whose mapped value differs from the stored one. */
  differences?: Record<string, FieldDifference>;
};

/**
 * Remembers, across the attempts of one delivery, which create actions
 * started and did not finish. Keys are `<model>:<id>`.
 */
export type CreateJournal = {
  has(key: string): boolean;
  add(key: string): Promise<void>;
  remove(key: string): Promise<void>;
  /**
   * Optional (the sync from Shopify has it, a delivery does not). Called
   * when a create action threw. True when the record is stored and the
   * journal's owner will run the create again later: the write then goes on
   * as if the create had finished, so the records the record owns are
   * written.
   */
  defer?(key: string, error: unknown): Promise<boolean>;
};

/**
 * How many model actions one Worker invocation may still run. The platform
 * limits the database queries of an invocation, so work that needs more (a
 * collection of thousands of products) stops with WorkBudgetExceededError and
 * continues in a new job, which finds what is already written unchanged.
 */
export type WorkBudget = { actionsLeft: number };

/** Action runs per invocation; each costs a handful of queries. */
export const ACTIONS_PER_INVOCATION = 150;

export const newWorkBudget = (): WorkBudget => ({
  actionsLeft: ACTIONS_PER_INVOCATION,
});

export class WorkBudgetExceededError extends Error {
  /** What was written before the budget ran out. */
  outcomes: RecordOutcome[] = [];

  constructor() {
    super("More to write than one invocation may; continuing in a new job");
    this.name = "WorkBudgetExceededError";
  }
}

export type ApplyOptions = {
  trigger: Trigger;
  dryRun?: boolean;
  /** Absent for a replay, which has no stored delivery to keep it on. */
  creates?: CreateJournal;
  /**
   * The sync from Shopify: a record whose values all equal the stored ones
   * is left alone. Without it the record's update action runs for every
   * delivery, as it did on the previous platform.
   */
  skipUnchangedRoot?: boolean;
  budget?: WorkBudget;
};

const spendAction = (options: ApplyOptions): void => {
  if (!options.budget) return;
  if (options.budget.actionsLeft <= 0) throw new WorkBudgetExceededError();
  options.budget.actionsLeft -= 1;
};

/** Rows read per query when looking up stored children. */
const LOOKUP_PAGE_SIZE = 250;

const canonical = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((key) => [key, canonical((value as RecordData)[key])])
    );
  }
  return value;
};

/** Equality that ignores the key order of JSON values. */
const isSameStoredValue = (left: unknown, right: unknown): boolean =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

const differencesOf = (
  existing: RecordData,
  normalized: RecordData
): Record<string, FieldDifference> => {
  const differences: Record<string, FieldDifference> = {};
  for (const [fieldName, mapped] of Object.entries(normalized)) {
    if (!isSameStoredValue(existing[fieldName], mapped)) {
      differences[fieldName] = { stored: existing[fieldName] ?? null, mapped };
    }
  }
  return differences;
};

const loadExisting = async (
  scope: RuntimeScope,
  modelName: string,
  ids: string[]
): Promise<Map<string, RecordData>> => {
  const executor = executorOf(scope);
  const existing = new Map<string, RecordData>();
  if (ids.length === 1) {
    const storedRecord = await maybeFindOne(executor, modelName, ids[0]);
    if (storedRecord) existing.set(String(storedRecord.id), storedRecord);
    return existing;
  }
  for (let start = 0; start < ids.length; start += LOOKUP_PAGE_SIZE) {
    const storedRecords = await findMany(executor, modelName, {
      filter: { id: { in: ids.slice(start, start + LOOKUP_PAGE_SIZE) } },
      first: LOOKUP_PAGE_SIZE,
    });
    for (const storedRecord of storedRecords) {
      existing.set(String(storedRecord.id), storedRecord);
    }
  }
  return existing;
};

/**
 * Run the model's delete action for a record. A record that is already gone
 * counts as deleted.
 */
async function deleteOne(
  scope: RuntimeScope,
  modelName: string,
  id: string,
  options: ApplyOptions,
  outcomes: RecordOutcome[]
): Promise<void> {
  if (!options.dryRun) spendAction(options);
  outcomes.push({ model: modelName, id, action: "delete" });
  if (options.dryRun) return;
  try {
    await runModelAction(scope, modelName, "delete", {
      id,
      trigger: options.trigger,
    });
  } catch (error) {
    if (!(error instanceof RecordNotFoundError)) throw error;
  }
}

async function applyChildren(
  scope: RuntimeScope,
  parentId: string,
  group: MappedChildren,
  options: ApplyOptions,
  outcomes: RecordOutcome[]
): Promise<void> {
  const executor = executorOf(scope);
  const parentFilter = { [group.parentIdField]: { equals: parentId } };
  const keptIds = new Set<string>();

  if (group.matchField) {
    // Children without an id of Shopify's: matched by a field among the
    // parent's stored children.
    const matchField = group.matchField;
    const stored: RecordData[] = [];
    for (let after: string | null = null; ; ) {
      const page: RecordData[] = await findMany(executor, group.model, {
        filter: parentFilter,
        // A fixed order, so that no row is missed between pages.
        sort: { id: "Ascending" },
        first: LOOKUP_PAGE_SIZE,
        after,
      });
      stored.push(...page);
      if (page.length < LOOKUP_PAGE_SIZE) break;
      after = btoa(String(stored.length - 1));
    }
    const storedByMatch = new Map(
      stored.map((storedChild) => [
        String(storedChild[matchField]),
        storedChild,
      ])
    );
    for (const record of group.records) {
      const existing = storedByMatch.get(String(record.fields[matchField]));
      const matched = existing
        ? { ...record, id: String(existing.id) }
        : record;
      const writtenId = await applyOne(
        scope,
        matched,
        existing,
        options,
        outcomes,
        { isRoot: false }
      );
      if (writtenId !== undefined) keptIds.add(writtenId);
    }
    if (!group.complete) return;
    // The stored children are all in hand: no second lookup.
    for (const storedChild of stored) {
      const storedId = String(storedChild.id);
      if (!keptIds.has(storedId)) {
        await deleteOne(scope, group.model, storedId, options, outcomes);
      }
    }
    return;
  } else {
    const existing = await loadExisting(
      scope,
      group.model,
      group.records.map((record) => record.id!)
    );
    for (const record of group.records) {
      keptIds.add(record.id!);
      await applyOne(
        scope,
        record,
        existing.get(record.id!),
        options,
        outcomes,
        { isRoot: false }
      );
    }
  }

  if (!group.complete) return;
  const storedIds = await findIdsMatching(executor, group.model, parentFilter);
  for (const storedId of storedIds) {
    if (!keptIds.has(storedId)) {
      await deleteOne(scope, group.model, storedId, options, outcomes);
    }
  }
}

/** Returns the record's id; undefined for a new record in a dry run. */
async function applyOne(
  scope: RuntimeScope,
  record: MappedRecord,
  existing: RecordData | undefined,
  options: ApplyOptions,
  outcomes: RecordOutcome[],
  position: { isRoot: boolean }
): Promise<string | undefined> {
  const model = modelMetadata(scope.runtime.metadata, record.model);
  const normalized = normalizeInput(model, record.fields);

  // Shopify does not deliver in order, and one resource arrives by several
  // routes (its own topic, or inside another resource's payload). Whatever
  // the route, data older than what is stored must not put old values back.
  const storedUpdatedAt = existing?.shopifyUpdatedAt;
  if (
    storedUpdatedAt instanceof Date &&
    record.shopifyUpdatedAt !== undefined &&
    record.shopifyUpdatedAt.getTime() < storedUpdatedAt.getTime()
  ) {
    outcomes.push({ model: record.model, id: record.id, action: "stale" });
    return record.id;
  }

  // Records this one links to are written first, so that the link finds them.
  const linkedIdsByModel = new Map<string, string[]>();
  for (const linkedRecord of record.linked) {
    if (linkedRecord.id === undefined) continue;
    linkedIdsByModel.set(linkedRecord.model, [
      ...(linkedIdsByModel.get(linkedRecord.model) ?? []),
      linkedRecord.id,
    ]);
  }
  const storedLinkedByModel = new Map<string, Map<string, RecordData>>();
  for (const [linkedModelName, linkedIds] of linkedIdsByModel) {
    storedLinkedByModel.set(
      linkedModelName,
      await loadExisting(scope, linkedModelName, linkedIds)
    );
  }
  for (const linkedRecord of record.linked) {
    await applyOne(
      scope,
      linkedRecord,
      linkedRecord.id === undefined
        ? undefined
        : storedLinkedByModel.get(linkedRecord.model)?.get(linkedRecord.id),
      options,
      outcomes,
      { isRoot: false }
    );
  }

  const differences = existing ? differencesOf(existing, normalized) : {};
  const hasChanges = Object.keys(differences).length > 0;
  // An earlier attempt stored this record and failed before its create
  // action finished: the create action runs again, on the stored record.
  const createUnfinished =
    record.id !== undefined &&
    options.creates?.has(journalKeyOf(record.model, record.id)) === true;
  // A parent's action runs for every delivery, as it did before; a child's
  // only when the delivery changes the child.
  const action: RecordAction =
    !existing || createUnfinished
      ? "create"
      : (position.isRoot && !options.skipUnchangedRoot) || hasChanges
        ? "update"
        : "unchanged";
  const outcome: RecordOutcome = {
    model: record.model,
    id: record.id,
    action,
    ...(options.dryRun && existing ? { differences } : {}),
  };
  outcomes.push(outcome);

  let id = record.id;
  if (!options.dryRun && action !== "unchanged") {
    spendAction(options);
    id = await writeOne(scope, record, action === "create", options);
    outcome.id = id;
  }

  if (id === undefined) return undefined;
  for (const group of record.children) {
    await applyChildren(scope, id, group, options, outcomes);
  }
  return id;
}

const journalKeyOf = (modelName: string, id: string): string =>
  `${modelName}:${id}`;

/** True when a write failed because a row with that id already exists. */
const isIdConflict = (error: unknown): boolean => {
  const messages: string[] = [];
  for (
    let current: unknown = error;
    current instanceof Error;
    current = (current as { cause?: unknown }).cause
  ) {
    messages.push(current.message);
  }
  return messages.some((message) =>
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_PRIMARYKEY/i.test(message)
  );
};

/** Returns the id of the written record. */
async function writeOne(
  scope: RuntimeScope,
  record: MappedRecord,
  isNew: boolean,
  options: ApplyOptions
): Promise<string> {
  const { trigger, creates } = options;
  const update = async (): Promise<string> => {
    await runModelAction(scope, record.model, "update", {
      id: record.id,
      input: record.fields,
      trigger,
    });
    return record.id!;
  };
  if (!isNew) return update();

  const journalKey =
    record.id === undefined ? undefined : journalKeyOf(record.model, record.id);
  const resumeCreate = journalKey !== undefined && creates?.has(journalKey);
  if (journalKey && !resumeCreate) await creates?.add(journalKey);
  try {
    const created = await runModelAction(scope, record.model, "create", {
      input: record.fields,
      trigger,
      newRecordId: record.id,
      resumeCreate,
    });
    if (journalKey) await creates?.remove(journalKey);
    return String(created.id);
  } catch (error) {
    // The app stores its own fields on a record before Shopify's webhook
    // arrives. When it did so between our lookup and the insert, the insert
    // meets the row: this delivery is then an update. Any other failure is
    // the action's own and must be seen, so the delivery is retried.
    if (resumeCreate || record.id === undefined || !isIdConflict(error)) {
      if (journalKey && (await creates?.defer?.(journalKey, error))) {
        return record.id!;
      }
      throw error;
    }
    if (journalKey) await creates?.remove(journalKey);
    return update();
  }
}

/** Write one mapped record and the records it owns. */
export async function applyRecord(
  scope: RuntimeScope,
  record: MappedRecord,
  options: ApplyOptions
): Promise<RecordOutcome[]> {
  const outcomes: RecordOutcome[] = [];
  const existing =
    record.id === undefined
      ? null
      : await maybeFindOne(executorOf(scope), record.model, record.id);
  try {
    await applyOne(scope, record, existing ?? undefined, options, outcomes, {
      isRoot: true,
    });
  } catch (error) {
    if (error instanceof WorkBudgetExceededError) error.outcomes = outcomes;
    throw error;
  }
  return outcomes;
}

/**
 * Delete a record Shopify reported as deleted, and before it the records it
 * owns (a product's variants, an order's line items).
 */
export async function deleteRecordById(
  scope: RuntimeScope,
  definition: ShopifyResource,
  id: string,
  options: ApplyOptions
): Promise<RecordOutcome[]> {
  const outcomes: RecordOutcome[] = [];
  const executor = executorOf(scope);
  const existing = await maybeFindOne(executor, definition.model, id);
  if (!existing) return outcomes;

  for (const child of definition.children ?? []) {
    const childModel = modelMetadata(
      scope.runtime.metadata,
      child.resource.model
    );
    const parentIdField = childModel.links.get(child.parentLink)!.idField;
    const childIds = await findIdsMatching(executor, child.resource.model, {
      [parentIdField]: { equals: id },
    });
    for (const childId of childIds) {
      outcomes.push(
        ...(await deleteRecordById(scope, child.resource, childId, options))
      );
    }
  }
  await deleteOne(scope, definition.model, id, options, outcomes);
  return outcomes;
}
