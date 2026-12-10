// `api.query(text, variables)`: the raw GraphQL reads a few lib files still
// make, answered from the database in the shape the previous platform's API
// gave them.
//
// Only what those reads use is understood: one or more root fields that list
// a model (`zones(first:, after:, filter:, sort:, search:)`), with
// `edges { node { … } }` and `pageInfo`. A node may select stored fields,
// linked records and has-many fields as nested connections with their own
// arguments. Anything else (mutations, fragments, directives, single-record
// fields) is refused with an error that names it.

import { RuntimeUsageError } from "./errors";
import type { Filter } from "./filter";
import { modelMetadata, type Metadata, type ModelMetadata } from "./metadata";
import {
  findMany,
  type FindManyOptions,
  type QueryExecutor,
  type SelectTree,
} from "./query";

type Variable = { variable: string };
type Value =
  | string
  | number
  | boolean
  | null
  | Variable
  | Value[]
  | { [key: string]: Value };

type Field = {
  name: string;
  alias: string;
  arguments: Record<string, Value>;
  selection: Field[] | undefined;
};

/** The `$name` references the parser made, to tell them from filter objects. */
const VARIABLE_REFERENCES = new WeakSet<object>();

const TOKEN_PATTERN =
  /\s+|,|#[^\n]*|("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(\.\.\.)|([A-Za-z_][A-Za-z0-9_]*)|(\$[A-Za-z_][A-Za-z0-9_]*)|([{}()[\]:!=@])/y;

type Token =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "name"; value: string }
  | { kind: "variable"; value: string }
  | { kind: "punctuation"; value: string };

const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  TOKEN_PATTERN.lastIndex = 0;
  let position = 0;
  while (position < text.length) {
    TOKEN_PATTERN.lastIndex = position;
    const match = TOKEN_PATTERN.exec(text);
    if (!match) {
      throw new RuntimeUsageError(
        `api.query: cannot read the query at position ${position}`
      );
    }
    position = TOKEN_PATTERN.lastIndex;
    if (match[1] !== undefined) {
      tokens.push({ kind: "string", value: JSON.parse(match[1]) as string });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: "number", value: Number(match[2]) });
    } else if (match[3] !== undefined) {
      throw new RuntimeUsageError("api.query: fragments are not supported");
    } else if (match[4] !== undefined) {
      tokens.push({ kind: "name", value: match[4] });
    } else if (match[5] !== undefined) {
      tokens.push({ kind: "variable", value: match[5].slice(1) });
    } else if (match[6] !== undefined) {
      tokens.push({ kind: "punctuation", value: match[6] });
    }
  }
  return tokens;
};

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private next(): Token {
    const token = this.tokens[this.index++];
    if (!token) throw new RuntimeUsageError("api.query: the query ends early");
    return token;
  }

  private isPunctuation(value: string): boolean {
    const token = this.peek();
    return token?.kind === "punctuation" && token.value === value;
  }

  private expectPunctuation(value: string): void {
    const token = this.next();
    if (token.kind !== "punctuation" || token.value !== value) {
      throw new RuntimeUsageError(`api.query: expected "${value}"`);
    }
  }

  private expectName(): string {
    const token = this.next();
    if (token.kind !== "name") {
      throw new RuntimeUsageError("api.query: expected a name");
    }
    return token.value;
  }

  parseDocument(): Field[] {
    const first = this.peek();
    if (first?.kind === "name") {
      if (first.value !== "query") {
        throw new RuntimeUsageError(
          `api.query: only queries are supported, not "${first.value}"`
        );
      }
      this.next();
      if (this.peek()?.kind === "name") this.next();
      // Variable definitions name types only; the values come with the call.
      if (this.isPunctuation("(")) {
        while (!this.isPunctuation(")")) this.next();
        this.next();
      }
    }
    const selection = this.parseSelection();
    if (this.peek()) {
      throw new RuntimeUsageError("api.query: one operation per call");
    }
    return selection;
  }

  private parseSelection(): Field[] {
    this.expectPunctuation("{");
    const fields: Field[] = [];
    while (!this.isPunctuation("}")) fields.push(this.parseField());
    this.next();
    return fields;
  }

  private parseField(): Field {
    let name = this.expectName();
    const alias = name;
    if (this.isPunctuation(":")) {
      this.next();
      name = this.expectName();
    }
    const fieldArguments: Record<string, Value> = {};
    if (this.isPunctuation("(")) {
      this.next();
      while (!this.isPunctuation(")")) {
        const argumentName = this.expectName();
        this.expectPunctuation(":");
        fieldArguments[argumentName] = this.parseValue();
      }
      this.next();
    }
    if (this.isPunctuation("@")) {
      throw new RuntimeUsageError("api.query: directives are not supported");
    }
    const selection = this.isPunctuation("{")
      ? this.parseSelection()
      : undefined;
    return { name, alias, arguments: fieldArguments, selection };
  }

  private parseValue(): Value {
    const token = this.next();
    if (token.kind === "string" || token.kind === "number") return token.value;
    if (token.kind === "variable") {
      const reference: Variable = { variable: token.value };
      VARIABLE_REFERENCES.add(reference);
      return reference;
    }
    if (token.kind === "name") {
      if (token.value === "true") return true;
      if (token.value === "false") return false;
      if (token.value === "null") return null;
      // An enum value, for example a sort direction.
      return token.value;
    }
    if (token.value === "[") {
      const items: Value[] = [];
      while (!this.isPunctuation("]")) items.push(this.parseValue());
      this.next();
      return items;
    }
    if (token.value === "{") {
      const entries: Record<string, Value> = {};
      while (!this.isPunctuation("}")) {
        const key = this.expectName();
        this.expectPunctuation(":");
        entries[key] = this.parseValue();
      }
      this.next();
      return entries;
    }
    throw new RuntimeUsageError("api.query: expected a value");
  }
}

/** `zones` → `zone`: the model a root list field reads. */
const modelOfListField = (
  metadata: Metadata,
  fieldName: string
): string | undefined => {
  for (const modelName of metadata.keys()) {
    if (
      fieldName === `${modelName}s` ||
      fieldName === `${modelName}es` ||
      (modelName.endsWith("y") && fieldName === `${modelName.slice(0, -1)}ies`)
    ) {
      return modelName;
    }
  }
  return undefined;
};

const serialize = (value: unknown): unknown =>
  value instanceof Date ? value.toISOString() : value;

type NestedConnection = { field: Field; targetModel: string; idField: string };

type NodePlan = {
  select: SelectTree;
  /** How each selected field is written into the node. */
  write: ((record: Record<string, unknown>, node: Record<string, unknown>) => void)[];
  connections: NestedConnection[];
};

const linkedNode = (
  metadata: Metadata,
  model: ModelMetadata,
  selection: Field[]
): { select: SelectTree; project: (record: unknown) => unknown } => {
  const plan = planNode(metadata, model, selection);
  if (plan.connections.length > 0) {
    throw new RuntimeUsageError(
      `api.query: a list inside the linked ${model.name} is not supported`
    );
  }
  return {
    select: plan.select,
    project: (record) => {
      if (record === null || record === undefined) return null;
      const node: Record<string, unknown> = {};
      for (const write of plan.write) {
        write(record as Record<string, unknown>, node);
      }
      return node;
    },
  };
};

function planNode(
  metadata: Metadata,
  model: ModelMetadata,
  selection: Field[]
): NodePlan {
  const plan: NodePlan = { select: { id: true }, write: [], connections: [] };
  for (const field of selection) {
    if (field.name === "__typename") {
      plan.write.push((_record, node) => {
        node[field.alias] = model.name;
      });
      continue;
    }
    if (model.stored.has(field.name) || field.name === "id") {
      plan.select[field.name] = true;
      plan.write.push((record, node) => {
        node[field.alias] = serialize(record[field.name]);
      });
      continue;
    }
    const link = model.links.get(field.name);
    if (link) {
      const linked = linkedNode(
        metadata,
        modelMetadata(metadata, link.targetModel),
        field.selection ?? []
      );
      plan.select[field.name] = linked.select;
      plan.write.push((record, node) => {
        node[field.alias] = linked.project(record[field.name]);
      });
      continue;
    }
    const children = model.children.get(field.name);
    if (children?.cardinality === "many") {
      plan.connections.push({
        field,
        targetModel: children.targetModel,
        idField: children.targetIdField,
      });
      continue;
    }
    throw new RuntimeUsageError(
      `api.query: cannot select "${field.name}" of ${model.name}`
    );
  }
  return plan;
}

const CONNECTION_ARGUMENTS = new Set([
  "first",
  "last",
  "after",
  "before",
  "filter",
  "sort",
  "search",
]);

async function readConnection(
  executor: QueryExecutor,
  modelName: string,
  field: Field,
  fieldArguments: Record<string, unknown>,
  parentFilter: Filter | undefined
): Promise<Record<string, unknown>> {
  for (const argumentName of Object.keys(fieldArguments)) {
    if (!CONNECTION_ARGUMENTS.has(argumentName)) {
      throw new RuntimeUsageError(
        `api.query: argument "${argumentName}" of ${field.name} is not supported`
      );
    }
  }
  const model = modelMetadata(executor.metadata, modelName);
  const edgesField = field.selection?.find((entry) => entry.name === "edges");
  const nodeField = edgesField?.selection?.find(
    (entry) => entry.name === "node"
  );
  for (const entry of field.selection ?? []) {
    if (entry.name !== "edges" && entry.name !== "pageInfo") {
      throw new RuntimeUsageError(
        `api.query: "${entry.name}" of ${field.name} is not supported`
      );
    }
  }
  const plan = planNode(executor.metadata, model, nodeField?.selection ?? []);

  const ownFilter = fieldArguments.filter as Filter | undefined;
  const filter: Filter | undefined =
    parentFilter && ownFilter
      ? ({ AND: [parentFilter, ownFilter] } as Filter)
      : (parentFilter ?? ownFilter);
  const records = await findMany(executor, modelName, {
    first: fieldArguments.first as number | undefined,
    last: fieldArguments.last as number | undefined,
    after: fieldArguments.after as string | undefined,
    before: fieldArguments.before as string | undefined,
    sort: fieldArguments.sort as FindManyOptions["sort"],
    search: fieldArguments.search as string | undefined,
    filter,
    select: plan.select,
  });

  const edges: Record<string, unknown>[] = [];
  for (const record of records as unknown as Record<string, unknown>[]) {
    const node: Record<string, unknown> = {};
    for (const write of plan.write) write(record, node);
    for (const connection of plan.connections) {
      node[connection.field.alias] = await readConnection(
        executor,
        connection.targetModel,
        connection.field,
        connection.field.arguments as Record<string, unknown>,
        { [connection.idField]: { equals: record.id } } as Filter
      );
    }
    edges.push({ [nodeField?.alias ?? "node"]: node });
  }

  const result: Record<string, unknown> = {};
  for (const entry of field.selection ?? []) {
    if (entry.name === "edges") result[entry.alias] = edges;
    if (entry.name === "pageInfo") {
      const pageInfo: Record<string, unknown> = {
        hasNextPage: records.hasNextPage,
        hasPreviousPage: records.hasPreviousPage,
        startCursor: records.startCursor ?? null,
        endCursor: records.endCursor ?? null,
      };
      result[entry.alias] = Object.fromEntries(
        (entry.selection ?? []).map((pageField) => [
          pageField.alias,
          pageInfo[pageField.name] ?? null,
        ])
      );
    }
  }
  return result;
}

/** Answers a raw GraphQL read from the database. */
export async function runGraphqlQuery(
  executor: QueryExecutor,
  text: string,
  variables: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const fields = new Parser(tokenize(text)).parseDocument();
  const resolveArguments = (field: Field): void => {
    field.arguments = Object.fromEntries(
      Object.entries(field.arguments).map(([name, value]) => [
        name,
        resolveVariables(value, variables),
      ])
    ) as Record<string, Value>;
    field.selection?.forEach(resolveArguments);
  };
  fields.forEach(resolveArguments);

  const data: Record<string, unknown> = {};
  for (const field of fields) {
    const modelName = modelOfListField(executor.metadata, field.name);
    if (!modelName) {
      throw new RuntimeUsageError(
        `api.query: "${field.name}" is not a list of a model`
      );
    }
    data[field.alias] = await readConnection(
      executor,
      modelName,
      field,
      field.arguments as Record<string, unknown>,
      undefined
    );
  }
  return data;
}

/** Replaces `$name` references by the call's variables. */
function resolveVariables(
  value: Value,
  variables: Record<string, unknown>
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => resolveVariables(item, variables));
  }
  if (VARIABLE_REFERENCES.has(value)) {
    return variables[(value as Variable).variable];
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      resolveVariables(item as Value, variables),
    ])
  );
}
