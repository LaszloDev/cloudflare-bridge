// Translate the filter objects the action and lib code already writes
// (`{ shopId: { equals: "1" }, OR: [...] }`) into SQL conditions.

import {
  and,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  not,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";

import { RuntimeUsageError } from "./errors";
import {
  modelMetadata,
  type Metadata,
  type ModelMetadata,
  type StoredField,
} from "./metadata";

export type Filter = Record<string, unknown> | Filter[];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date);

/** Convert a filter value to what the column stores. */
const toDriverValue = (field: StoredField, value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (field.kind === "dateTime" && !(value instanceof Date)) {
    return field.column.mapToDriverValue(new Date(value as string | number));
  }
  return field.column.mapToDriverValue(value);
};

const bound = (field: StoredField, value: unknown): SQL =>
  sql`${toDriverValue(field, value)}`;

/**
 * `column IN (...)` with a single bound parameter. D1 allows 100 bound
 * parameters per statement, and id lists are routinely longer than that.
 */
export const inList = (
  column: AnyColumn | SQL,
  driverValues: unknown[]
): SQL =>
  sql`${column} in (select value from json_each(${JSON.stringify(driverValues)}))`;

const escapeLike = (text: string): string =>
  text.replace(/[\\%_]/g, (character) => `\\${character}`);

const FALSE: SQL = sql`0`;

const fieldCondition = (
  model: ModelMetadata,
  field: StoredField,
  operators: unknown
): SQL | undefined => {
  if (!isPlainObject(operators)) {
    throw new RuntimeUsageError(
      `Filter on ${model.name}.${field.name} must be an object of operators`
    );
  }
  const column = field.column;
  const conditions: (SQL | undefined)[] = [];

  for (const [operator, value] of Object.entries(operators)) {
    if (value === undefined) continue;
    switch (operator) {
      case "equals":
        conditions.push(
          value === null ? isNull(column) : eq(column, bound(field, value))
        );
        break;
      case "notEquals":
        conditions.push(
          value === null
            ? isNotNull(column)
            : sql`${column} is not ${bound(field, value)}`
        );
        break;
      case "in": {
        const values = (value as unknown[]).map((entry) =>
          toDriverValue(field, entry)
        );
        conditions.push(values.length === 0 ? FALSE : inList(column, values));
        break;
      }
      case "notIn": {
        const values = (value as unknown[]).map((entry) =>
          toDriverValue(field, entry)
        );
        if (values.length > 0) {
          conditions.push(or(isNull(column), not(inList(column, values))));
        }
        break;
      }
      case "isSet":
        conditions.push(value ? isNotNull(column) : isNull(column));
        break;
      case "lessThan":
      case "before":
        conditions.push(lt(column, bound(field, value)));
        break;
      case "lessThanOrEqual":
        conditions.push(lte(column, bound(field, value)));
        break;
      case "greaterThan":
      case "after":
        conditions.push(gt(column, bound(field, value)));
        break;
      case "greaterThanOrEqual":
        conditions.push(gte(column, bound(field, value)));
        break;
      case "startsWith":
        conditions.push(
          sql`${like(column, `${escapeLike(String(value))}%`)} escape '\\'`
        );
        break;
      default:
        throw new RuntimeUsageError(
          `Unsupported filter operator "${operator}" on ${model.name}.${field.name}`
        );
    }
  }

  return and(...conditions);
};

/** Rows of `model` (both of its tables joined) as a FROM clause. */
export const fromModel = (model: ModelMetadata): SQL =>
  model.extTable
    ? sql`${model.table} left join ${model.extTable} on ${model.extIdColumn} = ${model.idColumn}`
    : sql`${model.table}`;

/**
 * For a scoped caller: the filter that limits which records of a model it may
 * see through a relation (`false`: none, `null`: all).
 */
export type RelationScope = (modelName: string) => Filter | null | false;

/**
 * The extra condition on a relation's model for a scoped caller; `false`
 * when the caller may see none of its records.
 */
export const scopeCondition = (
  metadata: Metadata,
  relationScope: RelationScope | undefined,
  modelName: string
): SQL | undefined | false => {
  if (!relationScope) return undefined;
  const scopeFilter = relationScope(modelName);
  if (scopeFilter === false) return false;
  if (scopeFilter === null) return undefined;
  return buildCondition(metadata, modelName, scopeFilter);
};

/**
 * Build the SQL condition for a filter on `modelName`. Returns undefined for
 * an empty filter. `relationScope` is applied to the join rows and far rows
 * of a has-many-through field.
 */
export function buildCondition(
  metadata: Metadata,
  modelName: string,
  filter: Filter | null | undefined,
  relationScope?: RelationScope
): SQL | undefined {
  if (filter === null || filter === undefined) return undefined;
  const model = modelMetadata(metadata, modelName);

  if (Array.isArray(filter)) {
    return and(
      ...filter.map((entry) =>
        buildCondition(metadata, modelName, entry, relationScope)
      )
    );
  }

  const conditions: (SQL | undefined)[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;

    if (key === "AND" || key === "OR") {
      const parts = (value as Filter[])
        .map((entry) =>
          buildCondition(metadata, modelName, entry, relationScope)
        )
        .filter((part): part is SQL => part !== undefined);
      if (parts.length > 0) {
        conditions.push(key === "AND" ? and(...parts) : or(...parts));
      } else if (key === "OR" && (value as Filter[]).length === 0) {
        conditions.push(FALSE);
      }
      continue;
    }
    if (key === "NOT") {
      const inner = buildCondition(
        metadata,
        modelName,
        value as Filter,
        relationScope
      );
      if (inner) conditions.push(not(inner));
      continue;
    }

    const storedField = model.stored.get(key);
    if (storedField) {
      conditions.push(fieldCondition(model, storedField, value));
      continue;
    }

    const link = model.links.get(key);
    if (link) {
      const idField = model.stored.get(link.idField)!;
      if (!isPlainObject(value)) {
        throw new RuntimeUsageError(
          `Filter on ${model.name}.${key} must be an object`
        );
      }
      const { isSet, ...targetFilter } = value;
      if (isSet !== undefined) {
        conditions.push(
          isSet ? isNotNull(idField.column) : isNull(idField.column)
        );
      }
      if (Object.keys(targetFilter).length > 0) {
        const target = modelMetadata(metadata, link.targetModel);
        const targetCondition = buildCondition(
          metadata,
          link.targetModel,
          targetFilter,
          relationScope
        );
        conditions.push(
          sql`${idField.column} in (select ${target.idColumn} from ${fromModel(target)}${targetCondition ? sql` where ${targetCondition}` : sql``})`
        );
      }
      continue;
    }

    const childrenField = model.children.get(key);
    if (childrenField) {
      if (!isPlainObject(value) || !("some" in value)) {
        throw new RuntimeUsageError(
          `Filter on ${model.name}.${key} supports only { some: ... }`
        );
      }
      const target = modelMetadata(metadata, childrenField.targetModel);
      const targetIdColumn = target.stored.get(
        childrenField.targetIdField
      )!.column;
      const targetCondition = buildCondition(
        metadata,
        childrenField.targetModel,
        value.some as Filter,
        relationScope
      );
      conditions.push(
        sql`${model.idColumn} in (select ${targetIdColumn} from ${fromModel(target)}${targetCondition ? sql` where ${targetCondition}` : sql``})`
      );
      continue;
    }

    const throughField = model.through.get(key);
    if (throughField) {
      if (!isPlainObject(value) || !("some" in value)) {
        throw new RuntimeUsageError(
          `Filter on ${model.name}.${key} supports only { some: ... }`
        );
      }
      const join = modelMetadata(metadata, throughField.joinModel);
      const target = modelMetadata(metadata, throughField.targetModel);
      const joinSourceIdColumn = join.stored.get(
        throughField.joinSourceIdField
      )!.column;
      const joinTargetIdColumn = join.stored.get(
        throughField.joinTargetIdField
      )!.column;
      // A scoped caller reaches the far rows only over join rows and far
      // rows it may read itself.
      const joinScope = scopeCondition(
        metadata,
        relationScope,
        throughField.joinModel
      );
      const targetScope = scopeCondition(
        metadata,
        relationScope,
        throughField.targetModel
      );
      if (joinScope === false || targetScope === false) {
        conditions.push(FALSE);
        continue;
      }
      const targetCondition = and(
        buildCondition(
          metadata,
          throughField.targetModel,
          value.some as Filter,
          relationScope
        ),
        targetScope
      );
      const joinCondition = and(
        sql`${joinTargetIdColumn} in (select ${target.idColumn} from ${fromModel(target)}${targetCondition ? sql` where ${targetCondition}` : sql``})`,
        joinScope
      );
      conditions.push(
        sql`${model.idColumn} in (select ${joinSourceIdColumn} from ${fromModel(join)} where ${joinCondition})`
      );
      continue;
    }

    throw new RuntimeUsageError(
      `Cannot filter ${model.name} by unknown field "${key}"`
    );
  }

  return and(...conditions);
}
