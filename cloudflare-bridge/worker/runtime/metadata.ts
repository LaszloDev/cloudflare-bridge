// Model metadata, derived once from the Drizzle schema. The Drizzle schema is
// the single source of truth: tables, columns and `relations()` there decide
// what `api.<model>` can read, filter and write.
//
// Conventions the generator and hand-written models follow:
//   - a model is a table export `<model>` that has a `<model>Rules` export
//   - app-owned fields of a Shopify model live in `<model>Ext` (same id)
//   - a column's property key is the field name; a belongs-to link `foo` is
//     the property `fooId` plus a `foo` relation
//   - `many()` / reverse `one()` relations are has-many / has-one fields
//   - a has-many-through field is an entry of the `<model>Through` export: it
//     names the model's has-many relation to the join model and the join
//     model's belongs-to link to the far model

import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  getTableUniqueName,
  is,
  normalizeRelation,
  One,
  Table,
  type AnyColumn,
} from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

import { RuntimeUsageError } from "./errors";

export type FieldKind =
  | "id"
  | "string"
  | "number"
  | "boolean"
  | "dateTime"
  | "json";

/** A field with its own column. */
export type StoredField = {
  name: string;
  column: AnyColumn;
  /** Which of the model's two tables holds the column. */
  location: "base" | "ext";
  kind: FieldKind;
};

/** A belongs-to field: `name` is the relation, `idField` its stored id. */
export type LinkField = {
  name: string;
  idField: string;
  targetModel: string;
};

/** A has-many or has-one field: rows of `targetModel` pointing back here. */
export type ChildrenField = {
  name: string;
  cardinality: "many" | "one";
  targetModel: string;
  /** The id field on the target model that holds this model's id. */
  targetIdField: string;
};

/**
 * A has-many-through field: rows of `targetModel` reached over the rows of
 * `joinModel`, each of which points at this model and at the far one.
 */
export type ThroughField = {
  name: string;
  joinModel: string;
  /** The id field on the join model that holds this model's id. */
  joinSourceIdField: string;
  /** The id field on the join model that holds the far model's id. */
  joinTargetIdField: string;
  targetModel: string;
};

/** One entry of a `<model>Through` export. */
export type ThroughDeclaration = {
  /** This model's has-many relation to the join model. */
  children: string;
  /** The join model's belongs-to relation to the far model. */
  link: string;
};

export type UniqueRule = string | { field: string; scopeByField: string };

export type ModelRules = {
  required: readonly string[];
  unique: readonly UniqueRule[];
  defaults: Readonly<Record<string, unknown>>;
  /** Fields computed on read; they have no column. */
  computed: readonly string[];
};

export type ModelMetadata = {
  name: string;
  table: SQLiteTable;
  /** The base table's primary key column. */
  idColumn: AnyColumn;
  extTable: SQLiteTable | undefined;
  /** The ext table's primary key column (equal to the base row's id). */
  extIdColumn: AnyColumn | undefined;
  stored: ReadonlyMap<string, StoredField>;
  links: ReadonlyMap<string, LinkField>;
  children: ReadonlyMap<string, ChildrenField>;
  through: ReadonlyMap<string, ThroughField>;
  /** Belongs-to relation name → id field, for the tracked record. */
  linkIdFields: ReadonlyMap<string, string>;
  rules: ModelRules;
};

export type Metadata = ReadonlyMap<string, ModelMetadata>;

const EXT_SUFFIX = "Ext";
const RULES_SUFFIX = "Rules";
const THROUGH_SUFFIX = "Through";
const EXT_RELATION_NAME = "ext";

const fieldKindOf = (column: AnyColumn): FieldKind => {
  switch (column.columnType) {
    case "SQLiteCustomColumn":
      return "id";
    case "SQLiteTimestamp":
      return "dateTime";
    case "SQLiteBoolean":
      return "boolean";
    case "SQLiteTextJson":
    case "SQLiteBlobJson":
      return "json";
    case "SQLiteNumericNumber":
    case "SQLiteNumeric":
    case "SQLiteReal":
    case "SQLiteInteger":
      return "number";
    default:
      return "string";
  }
};

const EMPTY_RULES: ModelRules = {
  required: [],
  unique: [],
  defaults: {},
  computed: [],
};

/** Build the metadata for every model in a Drizzle schema module. */
export function buildMetadata(schemaModule: Record<string, unknown>): Metadata {
  const relationalConfig = extractTablesRelationalConfig(
    schemaModule,
    createTableRelationsHelpers
  );
  const tableConfigs = relationalConfig.tables;

  const modelNames = Object.keys(schemaModule).filter(
    (exportName) =>
      is(schemaModule[exportName], Table) &&
      schemaModule[exportName + RULES_SUFFIX] !== undefined
  );

  const propertyKeyOf = (tableKey: string, column: AnyColumn): string => {
    const entry = Object.entries(tableConfigs[tableKey].columns).find(
      ([, candidate]) => candidate.name === column.name
    );
    if (!entry) {
      throw new Error(`Column ${column.name} is not part of ${tableKey}`);
    }
    return entry[0];
  };

  const models = new Map<string, ModelMetadata>();
  const throughByModel = new Map<string, Map<string, ThroughField>>();

  for (const modelName of modelNames) {
    const table = schemaModule[modelName] as SQLiteTable;
    const extExport = schemaModule[modelName + EXT_SUFFIX];
    const extTable = is(extExport, Table)
      ? (extExport as SQLiteTable)
      : undefined;

    const stored = new Map<string, StoredField>();
    const addColumns = (tableKey: string, location: "base" | "ext") => {
      for (const [fieldName, column] of Object.entries(
        tableConfigs[tableKey].columns
      )) {
        if (location === "ext" && fieldName === "id") continue;
        if (stored.has(fieldName)) {
          throw new Error(
            `${modelName}.${fieldName} is defined in both of its tables`
          );
        }
        stored.set(fieldName, {
          name: fieldName,
          column,
          location,
          kind: fieldKindOf(column),
        });
      }
    };
    addColumns(modelName, "base");
    if (extTable) addColumns(modelName + EXT_SUFFIX, "ext");

    const links = new Map<string, LinkField>();
    const children = new Map<string, ChildrenField>();

    const relationSources = [modelName];
    if (extTable) relationSources.push(modelName + EXT_SUFFIX);

    for (const tableKey of relationSources) {
      for (const [relationName, relation] of Object.entries(
        tableConfigs[tableKey].relations
      )) {
        if (relationName === EXT_RELATION_NAME) continue;

        const targetTableKey =
          relationalConfig.tableNamesMap[
            getTableUniqueName(relation.referencedTable)
          ];
        const targetModel =
          targetTableKey.endsWith(EXT_SUFFIX) &&
          modelNames.includes(targetTableKey.slice(0, -EXT_SUFFIX.length))
            ? targetTableKey.slice(0, -EXT_SUFFIX.length)
            : targetTableKey;

        const normalized = normalizeRelation(
          tableConfigs,
          relationalConfig.tableNamesMap,
          relation
        );
        const sourceField = propertyKeyOf(tableKey, normalized.fields[0]);
        const targetField = propertyKeyOf(
          targetTableKey,
          normalized.references[0]
        );

        if (is(relation, One) && sourceField !== "id") {
          links.set(relationName, {
            name: relationName,
            idField: sourceField,
            targetModel,
          });
        } else {
          children.set(relationName, {
            name: relationName,
            cardinality: is(relation, One) ? "one" : "many",
            targetModel,
            targetIdField: targetField,
          });
        }
      }
    }

    const throughFields = new Map<string, ThroughField>();
    throughByModel.set(modelName, throughFields);

    models.set(modelName, {
      name: modelName,
      table,
      idColumn: tableConfigs[modelName].columns.id,
      extTable,
      extIdColumn: extTable
        ? tableConfigs[modelName + EXT_SUFFIX].columns.id
        : undefined,
      stored,
      links,
      children,
      through: throughFields,
      linkIdFields: new Map(
        [...links.values()].map((link) => [link.name, link.idField])
      ),
      rules: {
        ...EMPTY_RULES,
        ...(schemaModule[modelName + RULES_SUFFIX] as Partial<ModelRules>),
      },
    });
  }

  // Through fields name relations of two models, so they are resolved once
  // every model's links and children are known.
  for (const modelName of modelNames) {
    const declarations = schemaModule[modelName + THROUGH_SUFFIX] as
      | Record<string, ThroughDeclaration>
      | undefined;
    if (!declarations) continue;
    const model = models.get(modelName)!;

    for (const [fieldName, declaration] of Object.entries(declarations)) {
      const childrenField = model.children.get(declaration.children);
      if (!childrenField || childrenField.cardinality !== "many") {
        throw new Error(
          `${modelName}.${fieldName}: "${declaration.children}" is not a has-many relation of ${modelName}`
        );
      }
      const joinLink = models
        .get(childrenField.targetModel)
        ?.links.get(declaration.link);
      if (!joinLink) {
        throw new Error(
          `${modelName}.${fieldName}: "${declaration.link}" is not a belongs-to relation of ${childrenField.targetModel}`
        );
      }
      if (
        model.stored.has(fieldName) ||
        model.links.has(fieldName) ||
        model.children.has(fieldName)
      ) {
        throw new Error(`${modelName}.${fieldName} is defined twice`);
      }
      throughByModel.get(modelName)!.set(fieldName, {
        name: fieldName,
        joinModel: childrenField.targetModel,
        joinSourceIdField: childrenField.targetIdField,
        joinTargetIdField: joinLink.idField,
        targetModel: joinLink.targetModel,
      });
    }
  }

  return models;
}

export const modelMetadata = (
  metadata: Metadata,
  modelName: string
): ModelMetadata => {
  const model = metadata.get(modelName);
  if (!model) throw new RuntimeUsageError(`Unknown model "${modelName}"`);
  return model;
};
