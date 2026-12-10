// Reads: `findMany` and friends, with the `select` / `filter` / `sort` /
// `first` / `after` options the action and lib code already uses.
//
// A select tree is resolved level by level: one query for the rows, then one
// query per selected relation for all rows at once. No per-row queries, and
// no limit on how many related rows come back.

import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";

import type { Database } from "../db/client";
import { computedField } from "./computed";
import {
  decodeCursor,
  encodeCursor,
  orderingOf,
  positionCondition,
  type SortKey,
} from "./cursor";
import { RecordNotFoundError, RuntimeUsageError } from "./errors";
import {
  buildCondition,
  inList,
  scopeCondition,
  type Filter,
  type RelationScope,
} from "./filter";
import { attachFileUrls, type FileUrlSigner } from "./files";
import { modelMetadata, type Metadata, type ModelMetadata } from "./metadata";
import type { RecordData } from "./record";
import { RecordList } from "./recordList";

export type SelectTree = Record<string, unknown>;
export type SortDirection = "Ascending" | "Descending";
export type Sort =
  | Record<string, SortDirection>
  | Record<string, SortDirection>[];

export type FindManyOptions = {
  filter?: Filter | null;
  select?: SelectTree | null;
  sort?: Sort | null;
  search?: string | null;
  first?: number | null;
  last?: number | null;
  after?: string | null;
  before?: string | null;
};

export type FindOneOptions = { select?: SelectTree | null };

export type QueryExecutor = {
  database: Database;
  metadata: Metadata;
  /**
   * Set for requests from the admin app: the filter that limits which
   * records of a model the caller may see through a relation (`false`: none).
   * Unset inside the backend, where the api acts for the system.
   */
  relationScope?: RelationScope;
  /**
   * Gives a stored file value its `url` on read (cloudflare-bridge/worker/runtime/files.ts).
   * Unset: file values are returned as stored.
   */
  fileUrls?: FileUrlSigner;
};

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 250;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ParsedSelect = {
  fields: Set<string>;
  links: Map<string, SelectTree | undefined>;
  children: Map<string, SelectTree | undefined>;
  through: Map<string, SelectTree | undefined>;
  computed: Set<string>;
};

const parseSelect = (
  model: ModelMetadata,
  select: SelectTree | null | undefined
): ParsedSelect => {
  const parsed: ParsedSelect = {
    fields: new Set(["id"]),
    links: new Map(),
    children: new Map(),
    through: new Map(),
    computed: new Set(),
  };

  if (!select || select._all === true) {
    for (const fieldName of model.stored.keys()) parsed.fields.add(fieldName);
    if (!select) return parsed;
  }

  for (const [key, value] of Object.entries(select)) {
    if (key === "__typename" || key === "_all") continue;
    if (value === false || value === undefined || value === null) continue;

    if (model.stored.has(key)) {
      parsed.fields.add(key);
      continue;
    }

    const link = model.links.get(key);
    if (link) {
      parsed.fields.add(link.idField);
      parsed.links.set(key, isPlainObject(value) ? value : undefined);
      continue;
    }

    const childrenField = model.children.get(key);
    if (childrenField) {
      let childSelect: SelectTree | undefined;
      if (isPlainObject(value)) {
        if (childrenField.cardinality === "many") {
          const edges = value.edges;
          const node = isPlainObject(edges) ? edges.node : undefined;
          childSelect = isPlainObject(node) ? node : undefined;
        } else {
          childSelect = value;
        }
      }
      parsed.children.set(key, childSelect);
      continue;
    }

    if (model.through.has(key)) {
      const edges = isPlainObject(value) ? value.edges : undefined;
      const node = isPlainObject(edges) ? edges.node : undefined;
      parsed.through.set(key, isPlainObject(node) ? node : undefined);
      continue;
    }

    if (model.rules.computed.includes(key)) {
      parsed.computed.add(key);
      for (const requiredField of computedField(model, key).requires) {
        parsed.fields.add(requiredField);
      }
      continue;
    }

    throw new RuntimeUsageError(
      `Cannot select unknown field "${key}" of ${model.name}`
    );
  }

  return parsed;
};

/**
 * D1 refuses a query whose result has more than 100 columns. A model's two
 * tables together can exceed that, so wide selections are read in groups.
 */
const MAX_RESULT_COLUMNS = 100;

const buildSelection = (
  executor: QueryExecutor,
  model: ModelMetadata,
  fieldNames: string[],
  condition: SQL | undefined,
  ordering: SQL[],
  limit?: number,
  uniqueColumnNames = false
) => {
  // In a batch, D1 returns rows keyed by column name. The model's two tables
  // share column names (`id`, legacy timestamps), so batched selections give
  // every column its own alias; values still pass through the column mapper.
  const selection: Record<string, unknown> = {};
  fieldNames.forEach((fieldName, index) => {
    const column = model.stored.get(fieldName)!.column;
    selection[fieldName] = uniqueColumnNames
      ? sql`${column}`.mapWith(column).as(`field_${index}`)
      : column;
  });

  // The table and selection are only known at run time, so the builder is
  // used untyped here; every value still passes through the column mappers.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query: any = (executor.database as any)
    .select(selection)
    .from(model.table);
  if (model.extTable) {
    query = query.leftJoin(
      model.extTable,
      eq(model.extIdColumn!, model.idColumn)
    );
  }
  if (condition) query = query.where(condition);
  if (ordering.length > 0) query = query.orderBy(...ordering);
  if (limit !== undefined) query = query.limit(limit);
  return query;
};

const fetchRows = async (
  executor: QueryExecutor,
  model: ModelMetadata,
  fieldNames: Iterable<string>,
  condition: SQL | undefined,
  ordering: SQL[],
  limit?: number
): Promise<RecordData[]> => {
  const otherFields = [...new Set(fieldNames)].filter(
    (fieldName) => fieldName !== "id"
  );
  const groupSize = MAX_RESULT_COLUMNS - 1;
  const groups: string[][] = [];
  for (
    let start = 0;
    start < Math.max(otherFields.length, 1);
    start += groupSize
  ) {
    groups.push(["id", ...otherFields.slice(start, start + groupSize)]);
  }

  if (groups.length === 1) {
    return (await buildSelection(
      executor,
      model,
      groups[0],
      condition,
      ordering,
      limit
    )) as RecordData[];
  }

  const queries = groups.map((group) =>
    buildSelection(executor, model, group, condition, ordering, limit, true)
  );

  // Every group runs the same query in one batch, so all groups see the same
  // rows in the same order.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const results = (await (executor.database as any).batch(
    queries
  )) as RecordData[][];
  const [rows, ...otherGroups] = results;
  const rowById = new Map(rows.map((row) => [row.id, row]));
  for (const groupRows of otherGroups) {
    for (const groupRow of groupRows) {
      const row = rowById.get(groupRow.id);
      if (row) Object.assign(row, groupRow);
    }
  }
  return rows;
};

const driverId = (model: ModelMetadata, id: unknown): unknown =>
  model.idColumn.mapToDriverValue(id);

const relationCondition = (
  executor: QueryExecutor,
  targetModelName: string
): SQL | undefined | false =>
  scopeCondition(executor.metadata, executor.relationScope, targetModelName);

/** Attach the selected relations to rows that were already loaded. */
const attachRelations = async (
  executor: QueryExecutor,
  model: ModelMetadata,
  rows: RecordData[],
  parsed: ParsedSelect
): Promise<void> => {
  if (rows.length === 0) return;

  for (const [linkName, linkSelect] of parsed.links) {
    const link = model.links.get(linkName)!;
    const target = modelMetadata(executor.metadata, link.targetModel);
    const targetIds = [
      ...new Set(
        rows
          .map((row) => row[link.idField])
          .filter((value) => value !== null && value !== undefined)
      ),
    ];
    const scopeCondition = relationCondition(executor, target.name);
    const targetRows =
      targetIds.length === 0 || scopeCondition === false
        ? []
        : await loadRows(
            executor,
            target,
            and(
              inList(
                target.idColumn,
                targetIds.map((id) => driverId(target, id))
              ),
              scopeCondition
            ),
            linkSelect
          );
    const targetById = new Map(targetRows.map((row) => [row.id, row]));
    for (const row of rows) {
      row[linkName] = targetById.get(row[link.idField] as string) ?? null;
    }
  }

  for (const [childrenName, childSelect] of parsed.children) {
    const childrenField = model.children.get(childrenName)!;
    const target = modelMetadata(executor.metadata, childrenField.targetModel);
    const targetIdField = target.stored.get(childrenField.targetIdField)!;

    const scopeCondition = relationCondition(executor, target.name);
    const childRows =
      scopeCondition === false
        ? []
        : await loadRows(
            executor,
            target,
            and(
              inList(
                targetIdField.column,
                rows.map((row) => driverId(model, row.id))
              ),
              scopeCondition
            ),
            childSelect,
            [childrenField.targetIdField]
          );

    const childrenByParent = new Map<unknown, RecordData[]>();
    for (const childRow of childRows) {
      const parentId = childRow[childrenField.targetIdField];
      const siblings = childrenByParent.get(parentId);
      if (siblings) siblings.push(childRow);
      else childrenByParent.set(parentId, [childRow]);
    }

    for (const row of rows) {
      const ownChildren = childrenByParent.get(row.id) ?? [];
      row[childrenName] =
        childrenField.cardinality === "many"
          ? { edges: ownChildren.map((node) => ({ node })) }
          : (ownChildren[0] ?? null);
    }
  }

  for (const [throughName, targetSelect] of parsed.through) {
    const throughField = model.through.get(throughName)!;
    const join = modelMetadata(executor.metadata, throughField.joinModel);
    const target = modelMetadata(executor.metadata, throughField.targetModel);

    // The join rows and the far rows are both limited to what the caller
    // may read.
    const joinScope = relationCondition(executor, join.name);
    const targetScope = relationCondition(executor, target.name);
    const joinRows =
      joinScope === false || targetScope === false
        ? []
        : await fetchRows(
            executor,
            join,
            [throughField.joinSourceIdField, throughField.joinTargetIdField],
            and(
              inList(
                join.stored.get(throughField.joinSourceIdField)!.column,
                rows.map((row) => driverId(model, row.id))
              ),
              joinScope
            ),
            [asc(join.idColumn)]
          );
    const targetIds = [
      ...new Set(
        joinRows
          .map((joinRow) => joinRow[throughField.joinTargetIdField])
          .filter((value) => value !== null && value !== undefined)
      ),
    ];
    const targetRows =
      targetIds.length === 0 || targetScope === false
        ? []
        : await loadRows(
            executor,
            target,
            and(
              inList(
                target.idColumn,
                targetIds.map((id) => driverId(target, id))
              ),
              targetScope
            ),
            targetSelect
          );
    const targetById = new Map(targetRows.map((row) => [row.id, row]));

    const targetsBySource = new Map<unknown, RecordData[]>();
    for (const joinRow of joinRows) {
      const targetRow = targetById.get(
        joinRow[throughField.joinTargetIdField] as string
      );
      if (!targetRow) continue;
      const sourceId = joinRow[throughField.joinSourceIdField];
      const reached = targetsBySource.get(sourceId);
      if (!reached) targetsBySource.set(sourceId, [targetRow]);
      else if (!reached.includes(targetRow)) reached.push(targetRow);
    }
    for (const row of rows) {
      row[throughName] = {
        edges: (targetsBySource.get(row.id) ?? []).map((node) => ({ node })),
      };
    }
  }

  for (const computedName of parsed.computed) {
    await computedField(model, computedName).resolve(executor, model, rows);
  }
};

/** Load rows matching `condition`, shaped by `select`, ordered by id. */
const loadRows = async (
  executor: QueryExecutor,
  model: ModelMetadata,
  condition: SQL | undefined,
  select: SelectTree | null | undefined,
  extraFields: string[] = [],
  ordering?: SQL[],
  limit?: number
): Promise<RecordData[]> => {
  const parsed = parseSelect(model, select);
  for (const fieldName of extraFields) parsed.fields.add(fieldName);

  const rows = await fetchRows(
    executor,
    model,
    parsed.fields,
    condition,
    ordering ?? [asc(model.idColumn)],
    limit
  );
  await attachFileUrls(executor.fileUrls, model, rows, parsed.fields);
  await attachRelations(executor, model, rows, parsed);
  return rows;
};

/**
 * The list's order: the `sort` fields, then the id. Only fields with their
 * own column can be sorted by; a computed field or a field of a related
 * record is refused.
 */
const buildSortKeys = (
  model: ModelMetadata,
  sort: Sort | null | undefined
): SortKey[] => {
  const sortKeys: SortKey[] = [];
  const entries = !sort ? [] : Array.isArray(sort) ? sort : [sort];
  for (const entry of entries) {
    for (const [fieldName, direction] of Object.entries(entry)) {
      const field = model.stored.get(fieldName);
      if (!field) {
        throw new RuntimeUsageError(
          `Cannot sort ${model.name} by unknown field "${fieldName}"`
        );
      }
      sortKeys.push({
        fieldName,
        column: field.column,
        descending: direction === "Descending",
      });
    }
  }
  // Stable order for paging.
  sortKeys.push({ fieldName: "id", column: model.idColumn, descending: false });
  return sortKeys;
};

const buildSearchCondition = (
  model: ModelMetadata,
  search: string | null | undefined
): SQL | undefined => {
  const terms = (search ?? "").trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return undefined;

  const textColumns = [...model.stored.values()]
    .filter((field) => field.kind === "string")
    .map((field) => field.column);
  if (textColumns.length === 0) return sql`0`;

  // Every term must appear in at least one text field.
  return and(
    ...terms.map((term) => {
      const pattern = `%${term.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
      return or(
        ...textColumns.map(
          (column) => sql`${column} like ${pattern} escape '\\'`
        )
      );
    })
  );
};

export async function findMany(
  executor: QueryExecutor,
  modelName: string,
  options: FindManyOptions = {}
): Promise<RecordList<RecordData>> {
  const model = modelMetadata(executor.metadata, modelName);

  const condition = and(
    buildCondition(
      executor.metadata,
      modelName,
      options.filter,
      executor.relationScope
    ),
    buildSearchCondition(model, options.search)
  );
  const sortKeys = buildSortKeys(model, options.sort);

  const pageSize = Math.min(
    Math.max(options.first ?? options.last ?? DEFAULT_PAGE_SIZE, 0),
    MAX_PAGE_SIZE
  );

  // `before`, or `last: N` without a cursor (the final N rows), reads the
  // list from its end; the rows are put back in the normal order below.
  const backward =
    !options.after &&
    (Boolean(options.before) || (Boolean(options.last) && !options.first));
  const cursorText = options.after || options.before || undefined;
  const cursor = cursorText ? decodeCursor(sortKeys, cursorText) : undefined;

  // The cursors are made from the rows' sort values, so those are loaded
  // too; the ones the caller did not select are removed again.
  const selectedFields = parseSelect(model, options.select).fields;
  const sortOnlyFields = sortKeys
    .map((sortKey) => sortKey.fieldName)
    .filter((fieldName) => !selectedFields.has(fieldName));

  const rows = await loadRows(
    executor,
    model,
    and(
      condition,
      cursor &&
        positionCondition(sortKeys, cursor, backward ? "before" : "after")
    ),
    options.select,
    sortOnlyFields,
    orderingOf(sortKeys, backward),
    pageSize + 1
  );
  const hasMoreRows = rows.length > pageSize;
  const pageRows = hasMoreRows ? rows.slice(0, pageSize) : rows;
  if (backward) pageRows.reverse();

  // The side the cursor came from has a page when a row still exists at or
  // beyond the cursor's position (the cursor's own row may be gone by now).
  const [rowOnCursorSide] = cursor
    ? await fetchRows(
        executor,
        model,
        ["id"],
        and(
          condition,
          positionCondition(
            sortKeys,
            cursor,
            backward ? "after" : "before",
            true
          )
        ),
        [],
        1
      )
    : [];
  const hasRowsOnCursorSide = rowOnCursorSide !== undefined;

  const pageInfo = {
    hasNextPage: backward ? hasRowsOnCursorSide : hasMoreRows,
    hasPreviousPage: backward ? hasMoreRows : hasRowsOnCursorSide,
    startCursor:
      pageRows.length > 0 ? encodeCursor(sortKeys, pageRows[0]) : undefined,
    endCursor:
      pageRows.length > 0
        ? encodeCursor(sortKeys, pageRows[pageRows.length - 1])
        : undefined,
  };
  for (const pageRow of pageRows) {
    for (const fieldName of sortOnlyFields) delete pageRow[fieldName];
  }

  // An empty page has no cursors: the page next to it is then the list's
  // first rows (going forward) or its final rows (going back).
  return RecordList.create(pageRows, pageInfo, (direction) =>
    findMany(executor, modelName, {
      ...options,
      first: direction === "next" ? pageSize : undefined,
      last: direction === "previous" ? pageSize : undefined,
      after: direction === "next" ? pageInfo.endCursor : undefined,
      before: direction === "previous" ? pageInfo.startCursor : undefined,
    })
  );
}

export async function maybeFindFirst(
  executor: QueryExecutor,
  modelName: string,
  options: FindManyOptions = {}
): Promise<RecordData | null> {
  const [first] = await findMany(executor, modelName, { ...options, first: 1 });
  return first ?? null;
}

export async function findFirst(
  executor: QueryExecutor,
  modelName: string,
  options: FindManyOptions = {}
): Promise<RecordData> {
  const first = await maybeFindFirst(executor, modelName, options);
  if (!first) {
    throw new RecordNotFoundError(modelName, "no record matches the filter");
  }
  return first;
}

export async function maybeFindOne(
  executor: QueryExecutor,
  modelName: string,
  id: unknown,
  options: FindOneOptions = {}
): Promise<RecordData | null> {
  if (id === null || id === undefined || id === "") return null;
  const model = modelMetadata(executor.metadata, modelName);
  const [row] = await loadRows(
    executor,
    model,
    eq(model.idColumn, sql`${driverId(model, id)}`),
    options.select
  );
  return row ?? null;
}

export async function findOne(
  executor: QueryExecutor,
  modelName: string,
  id: unknown,
  options: FindOneOptions = {}
): Promise<RecordData> {
  const row = await maybeFindOne(executor, modelName, id, options);
  if (!row) throw new RecordNotFoundError(modelName, `id ${String(id)}`);
  return row;
}

/** Ids of every row matching the filter (no paging). */
export async function findIdsMatching(
  executor: QueryExecutor,
  modelName: string,
  filter: Filter | null | undefined
): Promise<string[]> {
  const model = modelMetadata(executor.metadata, modelName);
  const rows = await fetchRows(
    executor,
    model,
    ["id"],
    buildCondition(
      executor.metadata,
      modelName,
      filter,
      executor.relationScope
    ),
    [asc(model.idColumn)]
  );
  return rows.map((row) => row.id as string);
}
