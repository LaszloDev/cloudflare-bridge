// Turns a Shopify webhook payload into records of the mirror models.
//
// The rule: a payload key is written when the model has a column of that
// name. The payloads use the REST Admin API's shape (snake_case keys, numeric
// ids, nested arrays for the resources a parent owns) and the columns carry
// the same names, so no list of fields is kept here. A key without a column
// is dropped; a column the payload does not mention keeps its stored value.
//
// The Shopify catalog (../catalog) supplies what a payload does not say by
// itself: a value to convert, a link whose id sits inside an object, the
// resources nested in a payload.
//
// The names must stay distinct for this to hold: a column of the app's own
// must not carry a name Shopify uses in the payload of that resource.

import {
  modelMetadata,
  type Metadata,
  type ModelMetadata,
  type StoredField,
} from "../../../runtime/metadata";
import type { RecordData } from "../../../runtime/record";
import type {
  FetchedValues,
  ShopifyChildResource,
  ShopifyField,
  ShopifyResource,
} from "../catalog";

export type Payload = Record<string, unknown>;

export type MappedChildren = {
  model: string;
  /** The id field on the child that holds the parent's id. */
  parentIdField: string;
  /** False when stored children missing from `records` must be kept. */
  complete: boolean;
  /** Set when children are matched by a field instead of by id. */
  matchField?: string;
  records: MappedRecord[];
};

/** One record of a mirror model, with the records it owns. */
export type MappedRecord = {
  model: string;
  /** Shopify's id; undefined for a child that is matched by a field. */
  id: string | undefined;
  fields: RecordData;
  /** When Shopify last changed the resource, if the payload says so. */
  shopifyUpdatedAt: Date | undefined;
  children: MappedChildren[];
  /**
   * Records the payload carried inside it that stand on their own (an
   * order's customer). Written before this record, which links to them.
   */
  linked: MappedRecord[];
};

export type MappingContext = {
  metadata: Metadata;
  shopId: string;
};

const GID_PATTERN = /^gid:\/\/shopify\/[A-Za-z]+\/(\d+)(?:\?.*)?$/;

/** The type named in a global id, for example `Order`. */
export const gidTypeOf = (value: unknown): string | undefined =>
  typeof value === "string"
    ? /^gid:\/\/shopify\/([A-Za-z]+)\//.exec(value)?.[1]
    : undefined;

/** The numeric id of a Shopify id in either form (`123` or a GID). */
export const numericIdOf = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string" || value === "") return undefined;
  if (/^\d+$/.test(value)) return value;
  return GID_PATTERN.exec(value)?.[1];
};

const isPlainObject = (value: unknown): value is Payload =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const valueAtPath = (payload: Payload, path: string): unknown => {
  let current: unknown = payload;
  for (const key of path.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
};

/**
 * Columns every row has for itself. The payload's `id` names the record and
 * is handled apart; its `created_at` and `updated_at` are Shopify's times and
 * belong to `shopify_created_at` and `shopify_updated_at`, while these two
 * columns say when the row was written here.
 */
const OWN_COLUMNS = new Set(["id", "created_at", "updated_at"]);

/** Where Shopify's times are, for models the catalog has no entry for. */
const SHOPIFY_TIME_PATHS: Readonly<Record<string, string>> = {
  shopify_created_at: "created_at",
  shopify_updated_at: "updated_at",
};

/** Used when the catalog says nothing about how to store a value. */
const storedValueOf = (field: StoredField, value: unknown): unknown => {
  if (value === null) return null;
  switch (field.kind) {
    case "string":
      // Amounts and other numbers the model keeps as text.
      return typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : value;
    case "number":
      return typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : value;
    default:
      return value;
  }
};

const columnsOf = (model: ModelMetadata): Map<string, StoredField> =>
  new Map(
    [...model.stored.values()].map((field) => [field.column.name, field])
  );

/**
 * Map one payload object to a record of the resource's model, and its nested
 * resources to child records. Returns undefined when the payload has no
 * usable id.
 */
export function mapPayload(
  context: MappingContext,
  resource: ShopifyResource,
  payload: Payload,
  parent?: {
    linkIdField: string;
    id: string;
    matchBy?: ShopifyChildResource["matchBy"];
  }
): MappedRecord | undefined {
  const model = modelMetadata(context.metadata, resource.model);
  const matchBy = parent?.matchBy;
  const id = matchBy ? undefined : numericIdOf(payload.id);
  if (id === undefined && !matchBy) return undefined;

  const columns = columnsOf(model);
  const shopIdField = model.links.get("shop")?.idField;
  const nestedKeys = new Set(
    [...(resource.children ?? []), ...(resource.linked ?? [])].map(
      (nested) => nested.payloadKey
    )
  );
  // A payload key another column takes its value from is that column's.
  const keysTakenByAnotherColumn = new Set(
    Object.entries(resource.fields)
      .filter(([column, entry]) => entry.payloadPath && columns.has(column))
      .map(([, entry]) => entry.payloadPath!)
  );
  const fields: RecordData = {};

  for (const [column, field] of columns) {
    if (OWN_COLUMNS.has(column)) continue;
    if (field.name === shopIdField) {
      fields[field.name] = context.shopId;
      continue;
    }
    if (parent && parent.linkIdField === field.name) {
      fields[field.name] = parent.id;
      continue;
    }

    const entry: ShopifyField | undefined = resource.fields[column];
    if (entry?.neverFromPayload) continue;
    const path = entry?.payloadPath ?? SHOPIFY_TIME_PATHS[column] ?? column;
    if (path === column) {
      if (nestedKeys.has(column) || keysTakenByAnotherColumn.has(column)) {
        continue;
      }
    }
    const value = valueAtPath(payload, path);
    if (value === undefined) continue;

    if (field.kind === "id") {
      // A value that is no Shopify id (a handle, for example) is not a link.
      if (value === null) fields[field.name] = null;
      else if (numericIdOf(value) !== undefined) {
        fields[field.name] = numericIdOf(value);
      }
      continue;
    }
    fields[field.name] = entry?.fromPayload
      ? entry.fromPayload(value)
      : storedValueOf(field, value);
  }

  if (matchBy) {
    const matchField = columns.get(matchBy.column);
    const matchValue = valueAtPath(payload, matchBy.payloadPath);
    if (matchValue === undefined || matchValue === null || !matchField) {
      return undefined;
    }
    fields[matchField.name] =
      matchField.kind === "id" ? numericIdOf(matchValue) : matchValue;
  }

  const children: MappedChildren[] = [];
  // Children hang on their parent's id; a record without one has none.
  const ownChildren = id === undefined ? [] : (resource.children ?? []);
  for (const child of ownChildren) {
    const parentId = id!;
    const nested = payload[child.payloadKey];
    if (nested === undefined || nested === null) continue;
    const childModel = modelMetadata(context.metadata, child.resource.model);
    const parentLink = childModel.links.get(child.parentLink);
    if (!parentLink) {
      throw new Error(
        `${child.resource.model} has no link "${child.parentLink}"`
      );
    }
    const nestedList = Array.isArray(nested) ? nested : [nested];
    const records = nestedList
      .filter(isPlainObject)
      .map((childPayload) =>
        mapPayload(context, child.resource, childPayload, {
          linkIdField: parentLink.idField,
          id: parentId,
          matchBy: child.matchBy,
        })
      )
      .filter((record): record is MappedRecord => record !== undefined);
    children.push({
      model: child.resource.model,
      matchField: child.matchBy
        ? columnsOf(childModel).get(child.matchBy.column)?.name
        : undefined,
      parentIdField: parentLink.idField,
      complete:
        child.complete &&
        (child.completeBelow === undefined ||
          nestedList.length < child.completeBelow),
      records,
    });
  }

  const linked: MappedRecord[] = [];
  for (const link of resource.linked ?? []) {
    const nested = payload[link.payloadKey];
    if (!isPlainObject(nested)) continue;
    const record = mapPayload(context, link.resource, nested);
    if (record) linked.push(record);
  }

  const updatedAt = payload.updated_at;
  return {
    model: resource.model,
    id,
    fields,
    shopifyUpdatedAt:
      !resource.unorderedUpdates &&
      typeof updatedAt === "string" &&
      !Number.isNaN(Date.parse(updatedAt))
        ? new Date(updatedAt)
        : undefined,
    children,
    linked,
  };
}

const assignColumns = (
  model: ModelMetadata,
  fields: RecordData,
  columnValues: Record<string, unknown>
): void => {
  const columns = columnsOf(model);
  for (const [column, value] of Object.entries(columnValues)) {
    const field = columns.get(column);
    if (field && value !== undefined) fields[field.name] = value;
  }
};

/** The fields of a record read from the Admin API, with its shop link. */
const fetchedFieldsOf = (
  model: ModelMetadata,
  shopId: string,
  columnValues: Record<string, unknown>
): RecordData => {
  const fields: RecordData = {};
  assignColumns(model, fields, columnValues);
  const shopIdField = model.links.get("shop")?.idField;
  if (shopIdField) fields[shopIdField] = shopId;
  return fields;
};

const dateOf = (value: unknown): Date | undefined =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(value)
    : undefined;

/** The record, or the child of it, that a list of owned records hangs on. */
const ownerOf = (
  record: MappedRecord,
  owner: { model: string; id: string } | undefined
): MappedRecord | undefined => {
  if (!owner) return record;
  for (const group of record.children) {
    if (group.model !== owner.model) continue;
    const child = group.records.find((candidate) => candidate.id === owner.id);
    if (child) return child;
  }
  return undefined;
};

/**
 * Add what was read from the Admin API to a mapped record: values for the
 * record and the records it owns, records it links to, and lists of owned
 * records no payload carries. As with a payload, a value is kept only when
 * the model has a column for it.
 */
export function mergeFetchedValues(
  context: MappingContext,
  record: MappedRecord,
  fetched: FetchedValues
): void {
  const { metadata, shopId } = context;
  if (fetched.columns) {
    assignColumns(
      modelMetadata(metadata, record.model),
      record.fields,
      fetched.columns
    );
  }
  for (const fetchedChildren of fetched.children ?? []) {
    const childModel = modelMetadata(metadata, fetchedChildren.model);
    for (const group of record.children) {
      if (group.model !== fetchedChildren.model) continue;
      for (const child of group.records) {
        const columnValues =
          child.id === undefined
            ? undefined
            : fetchedChildren.columnsById[child.id];
        if (columnValues) assignColumns(childModel, child.fields, columnValues);
      }
    }
  }
  for (const fetchedLinked of fetched.linked ?? []) {
    const linkedModel = modelMetadata(metadata, fetchedLinked.model);
    for (const linkedRecord of fetchedLinked.records) {
      record.linked.push({
        model: fetchedLinked.model,
        id: linkedRecord.id,
        fields: fetchedFieldsOf(linkedModel, shopId, linkedRecord.columns),
        shopifyUpdatedAt: dateOf(linkedRecord.columns.shopify_updated_at),
        children: [],
        linked: [],
      });
    }
  }
  for (const fetchedOwned of fetched.owned ?? []) {
    const owner = ownerOf(record, fetchedOwned.owner);
    // A variant the payload does not list: its media wait for a delivery
    // that lists it.
    if (!owner?.id) continue;
    const ownedModel = modelMetadata(metadata, fetchedOwned.model);
    const parentLink = ownedModel.links.get(fetchedOwned.parentLink);
    const matchField = columnsOf(ownedModel).get(fetchedOwned.matchBy);
    if (!parentLink || !matchField) {
      throw new Error(
        `${fetchedOwned.model} has no link "${fetchedOwned.parentLink}" or no column "${fetchedOwned.matchBy}"`
      );
    }
    owner.children.push({
      model: fetchedOwned.model,
      parentIdField: parentLink.idField,
      complete: fetchedOwned.complete,
      matchField: matchField.name,
      records: fetchedOwned.records.map((columnValues) => ({
        model: fetchedOwned.model,
        id: undefined,
        fields: {
          ...fetchedFieldsOf(ownedModel, shopId, columnValues),
          [parentLink.idField]: owner.id,
        },
        shopifyUpdatedAt: undefined,
        children: [],
        linked: [],
      })),
    });
  }
}
