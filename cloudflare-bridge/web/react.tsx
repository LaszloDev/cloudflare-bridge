// Hooks of the client shim, standing in for `@gadgetinc/react`. Same call
// shapes and the same `[{ data, fetching, error }, refetchOrRun]` tuples.
// `live: true` is polling: see livePolling.ts.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  descriptorOf,
  findManyRecords,
  modelNameOf,
  type ClientRecordList,
  type FindManyOptions,
} from "./client";
import {
  startLivePolling,
  stateAfterBackgroundFailure,
  stateAfterBackgroundSuccess,
  type QueryState,
} from "./livePolling";
import { authorizationHeaders, callGadget } from "./transport";

type RecordData = Record<string, any>;

export type HookState<Data> = {
  data: Data | undefined;
  fetching: boolean;
  error: Error | undefined;
  stale: boolean;
};

type QueryOptions = FindManyOptions & {
  live?: boolean;
  pause?: boolean;
  requestPolicy?: string;
  suspense?: boolean;
};

/** Stable key for an options object, so re-renders do not refetch. */
const keyOf = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, nested) =>
    typeof nested === "function" ? undefined : nested
  );

function useQuery<Data>(
  load: () => Promise<Data>,
  dependencyKey: string,
  paused: boolean,
  live = false
): [HookState<Data>, (options?: unknown) => Promise<void>] {
  const [state, setState] = useState<QueryState<Data>>({
    data: undefined,
    fetching: !paused,
    error: undefined,
    stale: false,
    dataKey: dependencyKey,
  });
  const loadReference = useRef(load);
  loadReference.current = load;
  const keyReference = useRef(dependencyKey);
  keyReference.current = dependencyKey;
  const requestNumber = useRef(0);
  const requestsInFlight = useRef(0);

  const run = useCallback(async () => {
    const thisRequest = ++requestNumber.current;
    const requestKey = keyReference.current;
    setState((previous) => ({ ...previous, fetching: true }));
    requestsInFlight.current += 1;
    try {
      const data = await loadReference.current();
      if (thisRequest === requestNumber.current) {
        setState({
          data,
          fetching: false,
          error: undefined,
          stale: false,
          dataKey: requestKey,
        });
      }
    } catch (error) {
      if (thisRequest === requestNumber.current) {
        setState((previous) => ({
          ...previous,
          fetching: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }));
      }
    } finally {
      requestsInFlight.current -= 1;
    }
  }, []);

  // A live query's poll. It waits its turn: nothing starts while another
  // request of this hook is in flight. A visible fetch started meanwhile
  // (new variables, `refetch()`) takes over, and this answer is dropped.
  const refreshInBackground = useCallback(async () => {
    if (requestsInFlight.current > 0) return;
    const thisRequest = ++requestNumber.current;
    const requestKey = keyReference.current;
    requestsInFlight.current += 1;
    try {
      const data = await loadReference.current();
      if (thisRequest === requestNumber.current) {
        setState((previous) =>
          stateAfterBackgroundSuccess(previous, data, requestKey)
        );
      }
    } catch (error) {
      if (thisRequest === requestNumber.current) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        setState((previous) =>
          stateAfterBackgroundFailure(previous, failure, requestKey)
        );
      }
    } finally {
      requestsInFlight.current -= 1;
    }
  }, []);

  useEffect(() => {
    if (!live || paused || typeof document === "undefined") return;
    return startLivePolling(() => void refreshInBackground(), document);
  }, [dependencyKey, live, paused, refreshInBackground]);

  // No answer lands after the component is gone.
  useEffect(
    () => () => {
      requestNumber.current += 1;
    },
    []
  );

  useEffect(() => {
    if (paused) {
      // A request still in flight must not land after the pause.
      requestNumber.current += 1;
      setState((previous) => ({ ...previous, fetching: false }));
      return;
    }
    void run();
  }, [dependencyKey, paused, run]);

  const refetch = useCallback(async () => {
    await run();
  }, [run]);

  // Data loaded for other variables (another id, another filter) is never
  // shown under the new ones, so a form cannot save one record's values
  // onto another.
  const { dataKey, ...hookState } = state;
  const current: HookState<Data> =
    dataKey === dependencyKey
      ? hookState
      : { ...hookState, data: undefined, fetching: !paused };
  return [current, refetch];
}

const requireModelName = (manager: unknown): string => {
  const model = modelNameOf(manager);
  if (!model) throw new Error("Expected a model manager such as api.vendor");
  return model;
};

const withoutHookOptions = (options?: QueryOptions): FindManyOptions => {
  if (!options) return {};
  const {
    live: _live,
    pause: _pause,
    requestPolicy: _requestPolicy,
    suspense: _suspense,
    ...rest
  } = options;
  return rest;
};

export function useFindMany(
  manager: unknown,
  options?: QueryOptions
): [HookState<ClientRecordList>, (options?: unknown) => Promise<void>] {
  const model = requireModelName(manager);
  const sentOptions = withoutHookOptions(options);
  return useQuery(
    () => findManyRecords(model, sentOptions),
    `${model}:${keyOf(sentOptions)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

export function useFindFirst(
  manager: unknown,
  options?: QueryOptions
): [HookState<RecordData>, (options?: unknown) => Promise<void>] {
  const model = requireModelName(manager);
  const sentOptions = withoutHookOptions(options);
  return useQuery(
    () =>
      callGadget<RecordData>({
        operation: "findFirst",
        model,
        options: sentOptions,
      }),
    `${model}:first:${keyOf(sentOptions)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

export function useMaybeFindFirst(
  manager: unknown,
  options?: QueryOptions
): [HookState<RecordData | null>, (options?: unknown) => Promise<void>] {
  const model = requireModelName(manager);
  const sentOptions = withoutHookOptions(options);
  return useQuery(
    () =>
      callGadget<RecordData | null>({
        operation: "maybeFindFirst",
        model,
        options: sentOptions,
      }),
    `${model}:maybeFirst:${keyOf(sentOptions)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

export function useFindOne(
  manager: unknown,
  id: string | number,
  options?: QueryOptions
): [HookState<RecordData>, (options?: unknown) => Promise<void>] {
  const model = requireModelName(manager);
  const select = options?.select;
  return useQuery(
    () =>
      callGadget<RecordData>({
        operation: "findOne",
        model,
        id,
        options: { select },
      }),
    `${model}:${String(id)}:${keyOf(select)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

export function useMaybeFindOne(
  manager: unknown,
  id: string | number,
  options?: QueryOptions
): [HookState<RecordData | null>, (options?: unknown) => Promise<void>] {
  const model = requireModelName(manager);
  const select = options?.select;
  return useQuery(
    () =>
      callGadget<RecordData | null>({
        operation: "maybeFindOne",
        model,
        id,
        options: { select },
      }),
    `${model}:maybe:${String(id)}:${keyOf(select)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

/** `useFindBy(api.vendor.findById, id, options)`. */
export function useFindBy(
  finder: (value: any, options?: any) => Promise<RecordData>,
  value: unknown,
  options?: QueryOptions
): [HookState<RecordData>, (options?: unknown) => Promise<void>] {
  const select = options?.select;
  return useQuery(
    () => finder(value, { select }),
    `${String(value)}:${keyOf(select)}`,
    Boolean(options?.pause),
    Boolean(options?.live)
  );
}

type ActionResult<Data> = [
  HookState<Data>,
  (variables?: RecordData) => Promise<HookState<Data>>,
];

/**
 * `useAction(api.vendor.update)` or `useAction(api.someGlobalAction)`.
 * The run function takes one variables object: `{ id, ...fields }` for a
 * model action, the params for a global action.
 */
export function useAction<Data = any>(
  action: (...callArguments: any[]) => Promise<any>,
  options?: { select?: unknown }
): ActionResult<Data> {
  const descriptor = descriptorOf(action);
  const [state, setState] = useState<HookState<Data>>({
    data: undefined,
    fetching: false,
    error: undefined,
    stale: false,
  });
  const select = options?.select;

  const run = useCallback(
    async (variables: RecordData = {}): Promise<HookState<Data>> => {
      setState((previous) => ({
        ...previous,
        fetching: true,
        error: undefined,
      }));
      try {
        let data: Data;
        if (descriptor?.kind === "model") {
          const { id, ...params } = variables;
          data = await callGadget<Data>({
            operation: "action",
            model: descriptor.model,
            action: descriptor.action,
            id,
            params,
            select,
          });
        } else if (descriptor?.kind === "global") {
          data = await callGadget<Data>({
            operation: "globalAction",
            action: descriptor.action,
            params: variables,
          });
        } else {
          data = await action(variables);
        }
        const nextState = {
          data,
          fetching: false,
          error: undefined,
          stale: false,
        };
        setState(nextState);
        return nextState;
      } catch (error) {
        const nextState = {
          data: undefined,
          fetching: false,
          error: error instanceof Error ? error : new Error(String(error)),
          stale: false,
        };
        setState(nextState);
        return nextState;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [action, keyOf(select)]
  );

  return [state, run];
}

export const useGlobalAction = useAction;

/**
 * `useFetch(path, options)`: a fetch to one of the app's own routes with the
 * session token. Sends on mount for GET unless `sendImmediately: false`.
 */
export function useFetch<Data = any>(
  path: string,
  options: RequestInit & { json?: boolean; sendImmediately?: boolean } = {}
): [HookState<Data>, (overrides?: RequestInit) => Promise<Data>] {
  const { json, sendImmediately, ...requestInit } = options;
  const method = (requestInit.method ?? "GET").toUpperCase();
  const [state, setState] = useState<HookState<Data>>({
    data: undefined,
    fetching: false,
    error: undefined,
    stale: false,
  });
  // Headers objects serialise to `{}`; key on their entries instead.
  const requestKey = keyOf({
    path,
    requestInit: {
      ...requestInit,
      headers: [...new Headers(requestInit.headers).entries()],
    },
  });

  const send = useCallback(
    async (overrides: RequestInit = {}): Promise<Data> => {
      setState((previous) => ({ ...previous, fetching: true }));
      try {
        const headers = new Headers(requestInit.headers);
        new Headers(overrides.headers).forEach((value, name) =>
          headers.set(name, value)
        );
        for (const [name, value] of Object.entries(
          await authorizationHeaders()
        )) {
          headers.set(name, value);
        }
        const response = await fetch(path, {
          ...requestInit,
          ...overrides,
          headers,
        });
        if (!response.ok)
          throw new Error(`Request failed with HTTP ${response.status}`);
        const data = (
          json ? await response.json() : await response.text()
        ) as Data;
        setState({ data, fetching: false, error: undefined, stale: false });
        return data;
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        setState((previous) => ({
          ...previous,
          fetching: false,
          error: failure,
        }));
        throw failure;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [requestKey, json]
  );

  const shouldSendImmediately = sendImmediately ?? method === "GET";
  useEffect(() => {
    if (shouldSendImmediately) void send().catch(() => undefined);
  }, [send, shouldSendImmediately]);

  return [state, send];
}
