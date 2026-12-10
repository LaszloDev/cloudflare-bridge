// Live queries of the client shim. The previous platform pushed changes over
// a WebSocket; here a hook with `live: true` asks again every few seconds
// while the tab is visible, and once right away when the tab becomes visible
// again. A background answer changes what the hook returns only when the
// data really changed, so components do not re-render for nothing.
//
// No DOM or React in this file: the hook (react.tsx) passes `document` in.

export const LIVE_POLL_INTERVAL_MS = 5000;

/** The part of `document` the polling needs. */
export type VisibilitySource = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * Call `refresh` every `intervalMs` while the page is visible, and when it
 * becomes visible again. Returns the function that stops it.
 */
export const startLivePolling = (
  refresh: () => void,
  visibilitySource: VisibilitySource,
  intervalMs = LIVE_POLL_INTERVAL_MS
): (() => void) => {
  const refreshWhenVisible = () => {
    if (visibilitySource.visibilityState === "visible") refresh();
  };
  const timer = setInterval(refreshWhenVisible, intervalMs);
  visibilitySource.addEventListener("visibilitychange", refreshWhenVisible);
  return () => {
    clearInterval(timer);
    visibilitySource.removeEventListener(
      "visibilitychange",
      refreshWhenVisible
    );
  };
};

export type QueryState<Data> = {
  data: Data | undefined;
  fetching: boolean;
  error: Error | undefined;
  stale: boolean;
  /** The variables `data` was loaded for. */
  dataKey: string;
};

/**
 * A result as text, to tell whether a new answer differs from the current
 * one. A record list is an array, so its page information is added.
 */
export const serializedResult = (data: unknown): string => {
  const list = data as {
    hasNextPage?: unknown;
    hasPreviousPage?: unknown;
    startCursor?: unknown;
    endCursor?: unknown;
  };
  const pageInformation =
    Array.isArray(data) && "hasNextPage" in data
      ? [
          list.hasNextPage,
          list.hasPreviousPage,
          list.startCursor,
          list.endCursor,
        ]
      : null;
  return JSON.stringify([data ?? null, pageInformation]);
};

const hasDataFor = <Data>(state: QueryState<Data>, requestKey: string) =>
  state.dataKey === requestKey && state.data !== undefined;

/**
 * The state after a background refetch answered. Equal data keeps the very
 * same state object (no re-render); changed data replaces `data` only.
 * `fetching` is never touched, and an error a visible fetch left stays until
 * the next visible fetch. Without data so far, this answer is the first load.
 */
export const stateAfterBackgroundSuccess = <Data>(
  previous: QueryState<Data>,
  data: Data,
  requestKey: string
): QueryState<Data> => {
  if (!hasDataFor(previous, requestKey)) {
    return { ...previous, data, error: undefined, dataKey: requestKey };
  }
  return serializedResult(previous.data) === serializedResult(data)
    ? previous
    : { ...previous, data };
};

/**
 * The state after a background refetch failed: the data on screen stays and
 * the error is not shown, unless there is no data yet.
 */
export const stateAfterBackgroundFailure = <Data>(
  previous: QueryState<Data>,
  error: Error,
  requestKey: string
): QueryState<Data> =>
  hasDataFor(previous, requestKey) ? previous : { ...previous, error };
