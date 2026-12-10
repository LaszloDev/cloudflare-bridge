// Writes straight to the tables: no action file, no hooks. This is what
// `api.internal.<model>` exposes, and what `save(record)` / `deleteRecord`
// use underneath.

import { eq, getTableName, sql } from "drizzle-orm";

import { idSequences } from "bridge-app/db/schema";

import { RecordNotFoundError, RuntimeUsageError } from "./errors";
import { fileValueToStore, isFileField } from "./files";
import { modelMetadata, type ModelMetadata } from "./metadata";
import type { QueryExecutor } from "./query";
import type { RecordData } from "./record";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date);

const coerceValue = (
  model: ModelMetadata,
  fieldName: string,
  value: unknown
): unknown => {
  if (value === null || value === undefined) return null;
  const field = model.stored.get(fieldName)!;
  // A blank form value means "not set" for anything that is not text.
  if (value === "" && field.kind !== "string" && field.kind !== "json") {
    return null;
  }
  switch (field.kind) {
    case "id": {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw new RuntimeUsageError(
          `${model.name}.${fieldName} must be a numeric id, got "${String(value)}"`
        );
      }
      return String(value);
    }
    case "dateTime":
      return value instanceof Date ? value : new Date(value as string | number);
    case "number":
      return typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : value;
    default:
      return value;
  }
};

/**
 * Turn caller input into stored field values: `{ vendor: { _link: "5" } }`
 * becomes `{ vendorId: "5" }`, date strings become dates. Unknown fields are
 * rejected.
 */
export function normalizeInput(
  model: ModelMetadata,
  input: RecordData
): RecordData {
  const values: RecordData = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;

    if (model.stored.has(key)) {
      values[key] = coerceValue(
        model,
        key,
        isFileField(model.name, key) ? fileValueToStore(value) : value
      );
      continue;
    }

    const link = model.links.get(key);
    if (link) {
      if (value === null) {
        values[link.idField] = null;
      } else if (isPlainObject(value) && "_link" in value) {
        // `{ _link: "" }` and `{ _link: null }` both clear the link.
        values[link.idField] = coerceValue(model, link.idField, value._link);
      } else if (isPlainObject(value) && "id" in value) {
        values[link.idField] = coerceValue(model, link.idField, value.id);
      } else {
        throw new RuntimeUsageError(
          `${model.name}.${key} must be set with { _link: id }`
        );
      }
      continue;
    }

    throw new RuntimeUsageError(
      `Cannot write unknown field "${key}" of ${model.name}`
    );
  }
  return values;
}

const splitByTable = (model: ModelMetadata, values: RecordData) => {
  const base: RecordData = {};
  const ext: RecordData = {};
  for (const [fieldName, value] of Object.entries(values)) {
    const field = model.stored.get(fieldName)!;
    (field.location === "ext" ? ext : base)[fieldName] = value;
  }
  return { base, ext };
};

// The tables are only known at run time, so the builder is used untyped; every
// value still passes through the column mappers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const untyped = (executor: QueryExecutor): any => executor.database;

/**
 * The value an upsert writes on conflict: the one the same statement tried
 * to insert. Referring to it costs no bound parameter, which keeps a wide
 * row inside D1's limit of 100 parameters per statement.
 */
const insertedValueOf = (model: ModelMetadata, fieldName: string) =>
  sql.raw(`excluded."${model.stored.get(fieldName)!.column.name}"`);

const extUpsert = (
  executor: QueryExecutor,
  model: ModelMetadata,
  id: string,
  extValues: RecordData
) =>
  untyped(executor)
    .insert(model.extTable)
    .values({ id, ...extValues })
    .onConflictDoUpdate({
      target: model.extIdColumn,
      set: Object.fromEntries(
        Object.keys(extValues).map((fieldName) => [
          fieldName,
          insertedValueOf(model, fieldName),
        ])
      ),
    });

const hasExtValues = (model: ModelMetadata, extValues: RecordData): boolean =>
  model.extTable !== undefined && Object.keys(extValues).length > 0;

/** Run statements as one atomic unit. */
const runTogether = async (
  executor: QueryExecutor,
  statements: unknown[]
): Promise<unknown[]> =>
  statements.length === 1
    ? [await statements[0]]
    : untyped(executor).batch(statements);

/**
 * The next ids for new rows of the model, in rising order, from one query.
 * Ids come from a per-table counter that only moves up, so a deleted row's id
 * is never reused. `floor` is an id the new ones must come after: the highest
 * id the same write gives its other rows by hand.
 */
export const allocateIds = async (
  executor: QueryExecutor,
  model: ModelMetadata,
  count: number,
  floor = 0
): Promise<string[]> => {
  if (count <= 0) return [];
  const tableName = getTableName(model.table);
  const highestStored = sql`max((select coalesce(max(${model.idColumn}), 0) from ${model.table}), ${floor})`;
  const [allocated] = (await untyped(executor).all(
    sql`insert into ${idSequences} (table_name, last_id)
        values (${tableName}, ${highestStored} + ${count})
        on conflict (table_name) do update
        set last_id = max(${idSequences.lastId}, ${highestStored}) + ${count}
        returning last_id as lastId`
  )) as { lastId: number }[];
  const firstId = allocated.lastId - count + 1;
  return Array.from({ length: count }, (_unused, index) =>
    String(firstId + index)
  );
};

/** The next id for a new row of the model. */
export const allocateId = async (
  executor: QueryExecutor,
  model: ModelMetadata
): Promise<string> => (await allocateIds(executor, model, 1))[0];

const withInsertDefaults = (
  model: ModelMetadata,
  input: RecordData
): RecordData => {
  const now = new Date();
  const values: RecordData = {
    ...normalizeInput(model, model.rules.defaults as RecordData),
    ...normalizeInput(model, input),
  };
  if (model.stored.has("createdAt")) values.createdAt ??= now;
  if (model.stored.has("updatedAt")) values.updatedAt ??= now;
  return values;
};

const hasNoId = (values: RecordData): boolean =>
  values.id === null || values.id === undefined;

/** The statements that insert a row whose values carry its id. */
const insertStatementsOf = (
  executor: QueryExecutor,
  model: ModelMetadata,
  values: RecordData
): unknown[] => {
  const { base, ext } = splitByTable(model, values);
  const statements: unknown[] = [
    untyped(executor).insert(model.table).values(base),
  ];
  if (hasExtValues(model, ext)) {
    statements.push(extUpsert(executor, model, String(values.id), ext));
  }
  return statements;
};

/**
 * The statements that insert a row, and the row's id (given, or allocated
 * here). Not run here, so the caller decides what runs together.
 */
export async function insertStatements(
  executor: QueryExecutor,
  modelName: string,
  input: RecordData
): Promise<{ id: string; statements: unknown[] }> {
  const model = modelMetadata(executor.metadata, modelName);
  const values = withInsertDefaults(model, input);
  const id = hasNoId(values)
    ? await allocateId(executor, model)
    : String(values.id);
  values.id = id;
  return { id, statements: insertStatementsOf(executor, model, values) };
}

/** Insert a row. Returns the new row's id. */
export async function insertRow(
  executor: QueryExecutor,
  modelName: string,
  input: RecordData
): Promise<string> {
  const { id, statements } = await insertStatements(executor, modelName, input);
  await runTogether(executor, statements);
  return id;
}

/**
 * Statements per `batch()` of a bulk write. D1 answers at most 1000 queries
 * in one Worker invocation and counts a batch as one, so a bulk write of
 * thousands of rows has to go in batches to fit a job. (Their ids take one
 * more query, whatever the number of rows.)
 */
const BULK_BATCH_STATEMENTS = 250;

const runInBatches = async (
  executor: QueryExecutor,
  statementGroups: unknown[][]
): Promise<void> => {
  let batch: unknown[] = [];
  const flush = async () => {
    if (batch.length > 0) await runTogether(executor, batch);
    batch = [];
  };
  for (const statements of statementGroups) {
    if (batch.length + statements.length > BULK_BATCH_STATEMENTS) await flush();
    batch.push(...statements);
  }
  await flush();
};

/** The highest whole-number id among the rows that bring their own. */
const highestGivenId = (rows: RecordData[]): number =>
  rows.reduce((highest, values) => {
    const given = hasNoId(values) ? Number.NaN : Number(values.id);
    return Number.isSafeInteger(given) && given > highest ? given : highest;
  }, 0);

/**
 * Insert rows, in batches (each batch is atomic). Returns the new rows' ids
 * in the order of the inputs. The rows without an id get theirs from one
 * query, after every id the other rows bring.
 */
export async function insertRows(
  executor: QueryExecutor,
  modelName: string,
  inputs: RecordData[]
): Promise<string[]> {
  const model = modelMetadata(executor.metadata, modelName);
  const rows = inputs.map((input) => withInsertDefaults(model, input));
  const rowsWithoutId = rows.filter(hasNoId);
  const allocatedIds = await allocateIds(
    executor,
    model,
    rowsWithoutId.length,
    highestGivenId(rows)
  );
  rowsWithoutId.forEach((values, index) => {
    values.id = allocatedIds[index];
  });
  for (const values of rows) values.id = String(values.id);

  await runInBatches(
    executor,
    rows.map((values) => insertStatementsOf(executor, model, values))
  );
  return rows.map((values) => String(values.id));
}

/**
 * Update the given fields of a row. Throws when the row does not exist.
 *
 * Returns the row's stored values after the update when one statement can
 * give them: a model with a single table. For a model with two tables it
 * returns undefined and the caller reads the row.
 */
export async function updateRow(
  executor: QueryExecutor,
  modelName: string,
  id: unknown,
  input: RecordData
): Promise<RecordData | undefined> {
  const model = modelMetadata(executor.metadata, modelName);
  const values = normalizeInput(model, input);
  delete values.id;
  if (model.stored.has("updatedAt")) values.updatedAt ??= new Date();

  const { base, ext } = splitByTable(model, values);
  const driverId = sql`${model.idColumn.mapToDriverValue(id)}`;
  const statements: unknown[] = [
    untyped(executor)
      .update(model.table)
      .set(base)
      .where(eq(model.idColumn, driverId))
      .returning(model.extTable ? { id: model.idColumn } : undefined),
  ];
  if (hasExtValues(model, ext)) {
    statements.push(extUpsert(executor, model, String(id), ext));
  }
  const [updated] = (await runTogether(executor, statements)) as [RecordData[]];
  if (updated.length === 0) {
    // The ext write above, if any, created a row for a base row that does not
    // exist; remove it again.
    if (hasExtValues(model, ext)) {
      await untyped(executor)
        .delete(model.extTable)
        .where(eq(model.extIdColumn!, driverId));
    }
    throw new RecordNotFoundError(modelName, `id ${String(id)}`);
  }
  return model.extTable ? undefined : updated[0];
}

const deleteStatements = (
  executor: QueryExecutor,
  model: ModelMetadata,
  id: unknown
): unknown[] => {
  const driverId = sql`${model.idColumn.mapToDriverValue(id)}`;
  const statements: unknown[] = [];
  if (model.extTable) {
    statements.push(
      untyped(executor)
        .delete(model.extTable)
        .where(eq(model.extIdColumn!, driverId))
    );
  }
  statements.push(
    untyped(executor).delete(model.table).where(eq(model.idColumn, driverId))
  );
  return statements;
};

/** Delete a row (from both of the model's tables, atomically). */
export async function deleteRow(
  executor: QueryExecutor,
  modelName: string,
  id: unknown
): Promise<void> {
  const model = modelMetadata(executor.metadata, modelName);
  await runTogether(executor, deleteStatements(executor, model, id));
}

/** Delete rows, in batches (each batch is atomic). */
export async function deleteRows(
  executor: QueryExecutor,
  modelName: string,
  ids: unknown[]
): Promise<void> {
  const model = modelMetadata(executor.metadata, modelName);
  await runInBatches(
    executor,
    ids.map((id) => deleteStatements(executor, model, id))
  );
}

/**
 * Insert the row, or update it when a row with this id already exists, in one
 * statement per table: two writers upserting the same id at the same time
 * (a pre-upsert and the Shopify webhook) both succeed. On update only the
 * given fields are written; columns that are not mentioned keep their values.
 * Returns the row's id.
 */
/**
 * The statements that insert a row with a given id, or update the given
 * fields when the row exists. Not run here, so callers can batch them.
 */
export function upsertStatements(
  executor: QueryExecutor,
  modelName: string,
  input: RecordData
): { id: string; statements: unknown[] } {
  const model = modelMetadata(executor.metadata, modelName);
  const id = String(input.id);

  const given = normalizeInput(model, input);
  delete given.id;
  const { base: givenBase, ext: givenExt } = splitByTable(model, given);
  const { base: insertBase } = splitByTable(model, {
    ...withInsertDefaults(model, input),
    id,
  });

  const updateSet: RecordData = Object.fromEntries(
    Object.keys(givenBase).map((fieldName) => [
      fieldName,
      insertedValueOf(model, fieldName),
    ])
  );
  if (model.stored.has("updatedAt")) updateSet.updatedAt ??= new Date();

  const statements: unknown[] = [
    untyped(executor)
      .insert(model.table)
      .values(insertBase)
      .onConflictDoUpdate({ target: model.idColumn, set: updateSet }),
  ];
  if (hasExtValues(model, givenExt)) {
    statements.push(extUpsert(executor, model, id, givenExt));
  }
  return { id, statements };
}

export async function upsertRow(
  executor: QueryExecutor,
  modelName: string,
  input: RecordData
): Promise<string> {
  if (input.id === null || input.id === undefined || input.id === "") {
    return insertRow(executor, modelName, input);
  }
  const { id, statements } = upsertStatements(executor, modelName, input);
  await runTogether(executor, statements);
  return id;
}
