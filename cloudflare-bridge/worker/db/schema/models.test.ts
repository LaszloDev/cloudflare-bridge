import { env } from "cloudflare:test";
import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  getTableColumns,
  is,
  normalizeRelation,
} from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import * as models from "bridge-app/db/schema/models";


// The app's model tables, checked against the conventions of
// cloudflare-bridge/docs/data-model.md and against the local D1 database the
// migrations were applied to.

/** D1 allows at most 100 columns per table. */
const MAX_COLUMNS_PER_TABLE = 100;

const modelTables = Object.entries(models).flatMap(([exportName, value]) =>
  is(value, SQLiteTable)
    ? [{ exportName, table: value, config: getTableConfig(value) }]
    : []
);

type ModelRules = {
  required: readonly string[];
  unique: readonly (string | { field: string; scopeByField: string })[];
  defaults: Record<string, unknown>;
  computed: readonly string[];
};

const modelRules = Object.entries(models).flatMap(([exportName, value]) =>
  exportName.endsWith("Rules")
    ? [
        {
          modelName: exportName.slice(0, -"Rules".length),
          rules: value as ModelRules,
        },
      ]
    : []
);

const propertyKeysOf = (exportName: string) => {
  const table = (models as Record<string, unknown>)[exportName];
  return is(table, SQLiteTable) ? Object.keys(getTableColumns(table)) : [];
};

describe("generated model schema", () => {
  it("creates every table with exactly the generated columns", async () => {
    const tableInfos = await env.DB.batch<{ name: string }>(
      modelTables.map(({ config }) =>
        env.DB.prepare(`PRAGMA table_info("${config.name}")`)
      )
    );

    const columnCounts = modelTables.map(({ config }, tableIndex) => {
      const databaseColumnNames = tableInfos[tableIndex].results
        .map((column) => column.name)
        .sort();
      const schemaColumnNames = config.columns
        .map((column) => column.name)
        .sort();
      expect(databaseColumnNames, config.name).toEqual(schemaColumnNames);
      return {
        tableName: config.name,
        columnCount: databaseColumnNames.length,
      };
    });

    const widestFirst = [...columnCounts].sort(
      (left, right) => right.columnCount - left.columnCount
    );
    console.log(
      [
        `model tables: ${columnCounts.length}`,
        `columns:      ${columnCounts.reduce((total, { columnCount }) => total + columnCount, 0)}`,
        `widest:       ${widestFirst
          .slice(0, 5)
          .map(({ tableName, columnCount }) => `${tableName} ${columnCount}`)
          .join(", ")}`,
      ].join("\n")
    );

    expect(columnCounts.length).toBeGreaterThan(0);
    expect(widestFirst[0].columnCount).toBeLessThanOrEqual(
      MAX_COLUMNS_PER_TABLE
    );
  });

  it("creates an index for every belongs-to column", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index'"
    ).all<{ name: string }>();
    const databaseIndexNames = new Set(results.map((index) => index.name));

    const schemaIndexNames = modelTables.flatMap(({ config }) =>
      config.indexes.map((index) => index.config.name)
    );
    expect(schemaIndexNames.length).toBeGreaterThan(0);
    expect(new Set(schemaIndexNames).size).toBe(schemaIndexNames.length);
    for (const indexName of schemaIndexNames) {
      expect(databaseIndexNames, indexName).toContain(indexName);
    }
  });

  it("emits no constraint that legacy data would violate", () => {
    for (const { config } of modelTables) {
      expect(config.foreignKeys, config.name).toHaveLength(0);
      expect(config.uniqueConstraints, config.name).toHaveLength(0);
      expect(config.checks, config.name).toHaveLength(0);
      for (const column of config.columns) {
        const columnPath = `${config.name}.${column.name}`;
        expect(column.notNull, columnPath).toBe(column.primary);
        expect(column.hasDefault, columnPath).toBe(false);
        expect(column.isUnique, columnPath).toBe(false);
      }
    }
  });

  it("pairs both sides of every relation", () => {
    const { tables, tableNamesMap } = extractTablesRelationalConfig(
      models,
      createTableRelationsHelpers
    );
    let relationCount = 0;
    for (const tableConfig of Object.values(tables)) {
      for (const relation of Object.values(tableConfig.relations)) {
        const { fields, references } = normalizeRelation(
          tables,
          tableNamesMap,
          relation
        );
        expect(fields.length, relation.fieldName).toBe(1);
        expect(references.length, relation.fieldName).toBe(1);
        relationCount += 1;
      }
    }
    console.log(`relations:    ${relationCount}`);
    expect(relationCount).toBeGreaterThan(0);
  });

  it("names only existing fields in the rules", () => {
    expect(modelRules.length).toBeGreaterThan(0);
    for (const { modelName, rules } of modelRules) {
      const basePropertyKeys = propertyKeysOf(modelName);
      const allPropertyKeys = new Set([
        ...basePropertyKeys,
        ...propertyKeysOf(`${modelName}Ext`),
      ]);
      const namedPropertyKeys = [
        ...rules.required,
        ...Object.keys(rules.defaults),
        ...rules.unique.flatMap((uniqueRule) =>
          typeof uniqueRule === "string"
            ? [uniqueRule]
            : [uniqueRule.field, uniqueRule.scopeByField]
        ),
      ];
      for (const propertyKey of namedPropertyKeys) {
        expect(allPropertyKeys, `${modelName}.${propertyKey}`).toContain(
          propertyKey
        );
      }
    }
  });
});
