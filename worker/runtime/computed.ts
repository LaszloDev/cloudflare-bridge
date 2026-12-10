// Computed fields: values derived on read, with no column of their own. Each
// one is resolved for all loaded rows in a single query. The fields
// themselves are the app's (`computedFields` of its settings); the helpers
// they are built with are here.

import { settings } from "bridge-app/settings";
import { sql } from "drizzle-orm";

import type { ComputedField } from "./bridgeSettings";
import { RuntimeUsageError } from "./errors";
import { inList } from "./filter";
import { modelMetadata, type ModelMetadata } from "./metadata";
import type { QueryExecutor } from "./query";
import type { RecordData } from "./record";

/** The executor's database, for a query built from metadata. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const untyped = (executor: QueryExecutor): any => executor.database;

/** The ids of the loaded rows as the database stores them. */
export const driverIds = (model: ModelMetadata, rows: RecordData[]): unknown[] =>
  rows.map((row) => model.idColumn.mapToDriverValue(row.id));

/** `count(<has-many field>)`: number of rows pointing at each loaded row. */
export const countOf = (
  fieldName: string,
  childrenFieldName: string
): ComputedField => ({
  requires: [],
  resolve: async (executor, model, rows) => {
    const childrenField = model.children.get(childrenFieldName);
    if (!childrenField) {
      throw new RuntimeUsageError(
        `${model.name}.${fieldName} counts unknown field "${childrenFieldName}"`
      );
    }
    const target = modelMetadata(executor.metadata, childrenField.targetModel);
    const targetIdField = target.stored.get(childrenField.targetIdField)!;
    const targetTable =
      targetIdField.location === "ext" ? target.extTable! : target.table;

    const counted = (await untyped(executor)
      .select({ parentId: targetIdField.column, total: sql<number>`count(*)` })
      .from(targetTable)
      .where(inList(targetIdField.column, driverIds(model, rows)))
      .groupBy(targetIdField.column)) as { parentId: string; total: number }[];

    const totalByParent = new Map(
      counted.map((entry) => [entry.parentId, Number(entry.total)])
    );
    for (const row of rows) {
      row[fieldName] = totalByParent.get(row.id as string) ?? 0;
    }
  },
});

let computedFieldsOfApp: Record<string, Record<string, ComputedField>> | undefined;
const computedFields = () => (computedFieldsOfApp ??= settings.computedFields());

export const computedField = (
  model: ModelMetadata,
  fieldName: string
): ComputedField => {
  const field = computedFields()[model.name]?.[fieldName];
  if (!field) {
    throw new RuntimeUsageError(
      `Computed field ${model.name}.${fieldName} has no implementation`
    );
  }
  return field;
};
