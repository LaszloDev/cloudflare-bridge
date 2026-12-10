// The functions action files import from "gadget-server" and
// "gadget-server/shopify": applyParams, save, deleteRecord,
// preventCrossShopDataAccess. They act on the tracked record of the action
// that is running, inside the current request scope.

import {
  CrossShopAccessError,
  InvalidRecordError,
  type ValidationIssue,
} from "./errors";
import { modelMetadata, type ModelMetadata } from "./metadata";
import { findOne, maybeFindFirst } from "./query";
import {
  changedValues,
  isNewRecord,
  markRecordPersisted,
  recordModelName,
  type RecordData,
  type TrackedRecord,
} from "./record";
import { currentScope, executorOf } from "./scope";
import { deleteRow, insertRow, normalizeInput, updateRow } from "./write";

const modelOf = (record: TrackedRecord): ModelMetadata =>
  modelMetadata(currentScope().runtime.metadata, recordModelName(record));

/** Copy the model's fields from the action params onto the record. */
export function applyParams(params: RecordData, record: TrackedRecord): void {
  const model = modelOf(record);
  // The id identifies the record; params never change it.
  const { id: _ignoredId, ...input } = (params?.[model.name] ??
    {}) as RecordData;
  Object.assign(record, normalizeInput(model, input));
}

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || value === "";

const validate = async (
  model: ModelMetadata,
  record: TrackedRecord
): Promise<void> => {
  const issues: ValidationIssue[] = [];

  for (const fieldName of model.rules.required) {
    const storedName = model.linkIdFields.get(fieldName) ?? fieldName;
    // A new record gets the field's default when it is stored.
    const defaulted =
      isNewRecord(record) &&
      record[storedName] === undefined &&
      fieldName in model.rules.defaults;
    if (isBlank(record[storedName]) && !defaulted) {
      issues.push({ apiIdentifier: fieldName, message: "is required" });
    }
  }

  const scope = currentScope();
  for (const rule of model.rules.unique) {
    const fieldName = typeof rule === "string" ? rule : rule.field;
    const scopeField =
      typeof rule === "string"
        ? undefined
        : (model.linkIdFields.get(rule.scopeByField) ?? rule.scopeByField);
    const value = record[fieldName];
    const touched =
      record.changed(fieldName) ||
      (scopeField !== undefined && record.changed(scopeField));
    if (isBlank(value) || !touched) continue;

    const filter: RecordData = { [fieldName]: { equals: value } };
    if (scopeField !== undefined) {
      filter[scopeField] = { equals: record[scopeField] ?? null };
    }
    if (!isNewRecord(record)) filter.id = { notEquals: record.id };

    const duplicate = await maybeFindFirst(executorOf(scope), model.name, {
      filter,
      select: { id: true },
    });
    if (duplicate) {
      issues.push({ apiIdentifier: fieldName, message: "is not unique" });
    }
  }

  if (issues.length > 0) throw new InvalidRecordError(model.name, issues);
};

const storedValues = (model: ModelMetadata, values: RecordData): RecordData =>
  Object.fromEntries(
    Object.entries(values).filter(([fieldName]) => model.stored.has(fieldName))
  );

/** Validate the record and write it: insert when new, else update. */
export async function save(record: TrackedRecord): Promise<void> {
  const model = modelOf(record);
  const executor = executorOf(currentScope());
  await validate(model, record);

  if (isNewRecord(record)) {
    const id = await insertRow(
      executor,
      model.name,
      storedValues(model, record.toJSON())
    );
    Object.assign(record, await findOne(executor, model.name, id));
    markRecordPersisted(record);
    return;
  }

  const changes = storedValues(model, changedValues(record));
  delete changes.id;
  if (Object.keys(changes).length === 0) return;
  const updatedAt = new Date();
  await updateRow(executor, model.name, record.id, { ...changes, updatedAt });
  if (model.stored.has("updatedAt")) record.updatedAt = updatedAt;
}

/** Delete the record's row. */
export async function deleteRecord(record: TrackedRecord): Promise<void> {
  const model = modelOf(record);
  await deleteRow(executorOf(currentScope()), model.name, record.id);
}

/**
 * Keep a shop-scoped request inside its own shop. With a current shop: a new
 * record is linked to that shop, and touching another shop's record throws.
 * Without one (webhooks before the shop is selected, system jobs) it does
 * nothing.
 */
export async function preventCrossShopDataAccess(
  _params: RecordData,
  record: TrackedRecord
): Promise<void> {
  const scope = currentScope();
  const shopId =
    scope.session?.get("shop") ?? scope.connections.shopify.currentShopId;
  if (!shopId) return;

  const model = modelOf(record);
  if (model.name === "shopifyShop") {
    if (!isNewRecord(record) && String(record.id) !== String(shopId)) {
      throw new CrossShopAccessError(model.name);
    }
    return;
  }

  const shopLink = model.links.get("shop");
  if (!shopLink) return;

  const recordShopId = record[shopLink.idField];
  const originalShopId = record.changes(shopLink.idField).previous;
  if (isNewRecord(record) || isBlank(originalShopId)) {
    if (!isBlank(recordShopId) && String(recordShopId) !== String(shopId)) {
      throw new CrossShopAccessError(model.name);
    }
    record[shopLink.idField] = String(shopId);
    return;
  }
  if (
    String(originalShopId) !== String(shopId) ||
    String(recordShopId) !== String(shopId)
  ) {
    throw new CrossShopAccessError(model.name);
  }
}
