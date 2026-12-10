// `Client` of the client shim: the `api` object the admin app already uses
// (`api.vendor.findMany(...)`, `api.vendor.update(id, {...})`,
// `api.writeOrderComment({...})`), backed by POST /api/gadget.
//
// The browser has no list of models, so every `api.<name>` is one object
// that is both: called as a function it runs the global action `<name>`,
// and its members (`findMany`, `update`, …) act on the model `<name>`.

import { callGadget } from "./transport";

/** The server's page size when a list names none (cloudflare-bridge/worker/runtime/query.ts). */
const DEFAULT_PAGE_SIZE = 50;

type RecordData = Record<string, any>;

export type PageInfo = {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
};

export type FindManyOptions = {
  filter?: unknown;
  select?: unknown;
  sort?: unknown;
  search?: string | null;
  first?: number | null;
  last?: number | null;
  after?: string | null;
  before?: string | null;
  // Not sent: the hooks implement live queries by polling (react.tsx).
  live?: boolean;
};

/** An array of records that knows its page and can load the next one. */
export class ClientRecordList<Item = RecordData> extends Array<Item> {
  hasNextPage = false;
  hasPreviousPage = false;
  startCursor: string | null = null;
  endCursor: string | null = null;
  #loadPage:
    | ((direction: "next" | "previous") => Promise<ClientRecordList<Item>>)
    | undefined;

  static get [Symbol.species]() {
    return Array;
  }

  static fromResponse<Item>(
    records: Item[],
    pageInfo: PageInfo,
    loadPage: (
      direction: "next" | "previous"
    ) => Promise<ClientRecordList<Item>>
  ): ClientRecordList<Item> {
    const list = new ClientRecordList<Item>();
    for (const record of records) list.push(record);
    Object.assign(list, pageInfo);
    list.#loadPage = loadPage;
    return list;
  }

  nextPage(): Promise<ClientRecordList<Item>> {
    if (!this.hasNextPage || !this.#loadPage) {
      return Promise.reject(new Error("There is no next page"));
    }
    return this.#loadPage("next");
  }

  previousPage(): Promise<ClientRecordList<Item>> {
    if (!this.hasPreviousPage || !this.#loadPage) {
      return Promise.reject(new Error("There is no previous page"));
    }
    return this.#loadPage("previous");
  }

  toJSON(): Item[] {
    return [...this];
  }
}

/** What a hook needs to know about the function it was handed. */
export type ActionDescriptor =
  | { kind: "model"; model: string; action: string }
  | { kind: "global"; action: string };

export const ACTION_DESCRIPTOR = Symbol("gadgetActionDescriptor");
export const MODEL_NAME = Symbol("gadgetModelName");

const describe = <Callable extends object>(
  callable: Callable,
  descriptor: ActionDescriptor
): Callable =>
  Object.defineProperty(callable, ACTION_DESCRIPTOR, { value: descriptor });

export const descriptorOf = (callable: unknown): ActionDescriptor | undefined =>
  (callable as Record<symbol, ActionDescriptor> | undefined)?.[
    ACTION_DESCRIPTOR
  ];

export const modelNameOf = (manager: unknown): string | undefined =>
  (manager as Record<symbol, string> | undefined)?.[MODEL_NAME];

export async function findManyRecords(
  model: string,
  options: FindManyOptions = {}
): Promise<ClientRecordList> {
  const { live: _live, ...sentOptions } = options;
  const response = await callGadget<{
    records: RecordData[];
    pageInfo: PageInfo;
  }>({
    operation: "findMany",
    model,
    options: sentOptions,
  });
  // The neighbouring page keeps this page's size. An empty page has no
  // cursors: the page next to it is then the list's first rows (going
  // forward) or its final rows (going back).
  // Without a size the server's default applies; it is named here because
  // "the final rows" can only be asked for with a number (`last`).
  const pageSize = sentOptions.first ?? sentOptions.last ?? DEFAULT_PAGE_SIZE;
  return ClientRecordList.fromResponse(
    response.records,
    response.pageInfo,
    (direction) =>
      findManyRecords(
        model,
        direction === "next"
          ? {
              ...sentOptions,
              first: pageSize,
              after: response.pageInfo.endCursor,
              before: null,
              last: null,
            }
          : {
              ...sentOptions,
              last: pageSize,
              before: response.pageInfo.startCursor,
              after: null,
              first: null,
            }
      )
  );
}

const runModelAction = (
  model: string,
  action: string,
  id: string | number | undefined,
  params: RecordData | undefined,
  options?: { select?: unknown }
) =>
  callGadget<RecordData | null>({
    operation: "action",
    model,
    action,
    id,
    params,
    select: options?.select,
  });

const CREATE_ACTIONS = new Set(["create"]);

const createModelMembers = (model: string) => {
  const findOne = (id: string | number, options?: { select?: unknown }) =>
    callGadget<RecordData>({ operation: "findOne", model, id, options });
  const maybeFindOne = (id: string | number, options?: { select?: unknown }) =>
    callGadget<RecordData | null>({
      operation: "maybeFindOne",
      model,
      id,
      options,
    });

  const members: Record<string | symbol, unknown> = {
    [MODEL_NAME]: model,
    findMany: (options?: FindManyOptions) => findManyRecords(model, options),
    findFirst: (options?: FindManyOptions) =>
      callGadget<RecordData>({
        operation: "findFirst",
        model,
        options: stripLive(options),
      }),
    maybeFindFirst: (options?: FindManyOptions) =>
      callGadget<RecordData | null>({
        operation: "maybeFindFirst",
        model,
        options: stripLive(options),
      }),
    findOne,
    maybeFindOne,
    findById: findOne,
    maybeFindById: maybeFindOne,
    bulkCreate: async (
      inputs: RecordData[],
      options?: { select?: unknown }
    ) => {
      const created = [];
      for (const input of inputs) {
        created.push(
          await runModelAction(model, "create", undefined, input, options)
        );
      }
      return created;
    },
    bulkUpdate: async (
      inputs: RecordData[],
      options?: { select?: unknown }
    ) => {
      const updated = [];
      for (const { id, ...fields } of inputs) {
        updated.push(
          await runModelAction(model, "update", id, fields, options)
        );
      }
      return updated;
    },
    bulkDelete: async (ids: (string | number)[]) => {
      for (const id of ids)
        await runModelAction(model, "delete", id, undefined);
    },
  };
  return members;
};

const stripLive = (options?: FindManyOptions) => {
  if (!options) return undefined;
  const { live: _live, ...sentOptions } = options;
  return sentOptions;
};

/** `api.<model>.<action>(id, params)`, or `(params)` for a create action. */
const modelActionFunction = (model: string, action: string) =>
  describe(
    (...callArguments: unknown[]) => {
      if (CREATE_ACTIONS.has(action)) {
        const [params, options] = callArguments as [
          RecordData?,
          { select?: unknown }?,
        ];
        return runModelAction(model, action, undefined, params, options);
      }
      const [id, params, options] = callArguments as [
        string | number,
        RecordData?,
        { select?: unknown }?,
      ];
      return runModelAction(model, action, id, params, options);
    },
    { kind: "model", model, action }
  );

/** `findByHandle(value)` and the like: the first record with that value. */
const findByFunction =
  (model: string, fieldName: string) =>
  async (value: unknown, options?: { select?: unknown }) => {
    const record = await callGadget<RecordData | null>({
      operation: "maybeFindFirst",
      model,
      options: {
        filter: { [fieldName]: { equals: value } },
        select: options?.select,
      },
    });
    if (!record) throw new Error(`${model} record not found by ${fieldName}`);
    return record;
  };

const createNamespaceEntry = (name: string) => {
  const members = createModelMembers(name);
  const globalAction = describe(
    (params?: RecordData) =>
      callGadget({ operation: "globalAction", action: name, params }),
    { kind: "global", action: name }
  );
  return new Proxy(globalAction, {
    get(target, property) {
      if (property in members) return members[property];
      if (typeof property !== "string") return Reflect.get(target, property);
      if (property === "then") return undefined;
      const findByMatch = property.match(/^findBy([A-Z]\w*)$/);
      if (findByMatch) {
        const fieldName =
          findByMatch[1]![0]!.toLowerCase() + findByMatch[1]!.slice(1);
        return (members[property] = findByFunction(name, fieldName));
      }
      if (property in target) return Reflect.get(target, property);
      return (members[property] = modelActionFunction(name, property));
    },
  });
};

export class Client {
  readonly environment: string | undefined;

  constructor(options: { environment?: string } = {}) {
    this.environment = options.environment;
    const entries = new Map<string, unknown>();
    return new Proxy(this, {
      get(target, property, receiver) {
        if (typeof property !== "string" || property in target) {
          return Reflect.get(target, property, receiver);
        }
        if (property === "then") return undefined;
        let entry = entries.get(property);
        if (!entry) {
          entry = createNamespaceEntry(property);
          entries.set(property, entry);
        }
        return entry;
      },
    });
  }
}
