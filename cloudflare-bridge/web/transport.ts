// Transport of the client shim: every model read, model action and global
// action goes to `POST /api/gadget` on the Worker (cloudflare-bridge/worker/http/gadgetRoutes.ts)
// with the App Bridge session token. Responses are turned back into what the
// previous platform's client returned: records with Date objects, lists with
// page information. Requests are plain JSON: a Date in the params is sent as
// its ISO text, a File as its base64 file input (fileUpload.ts).

import { encodeFiles, FileTooLargeError } from "./fileUpload";
import { isStandalone } from "./standalone";
import { reviveMarkedDates } from "./dateWire";

type ShopifyGlobal = { idToken(): Promise<string> };

declare global {
  interface Window {
    shopify?: ShopifyGlobal;
  }
}

export type GadgetRequest =
  | {
      operation: "findMany" | "findFirst" | "maybeFindFirst";
      model: string;
      options?: Record<string, unknown>;
    }
  | {
      operation: "findOne" | "maybeFindOne";
      model: string;
      id: string | number;
      options?: { select?: unknown };
    }
  | {
      operation: "action";
      model: string;
      action: string;
      id?: string | number;
      params?: Record<string, unknown>;
      select?: unknown;
    }
  | {
      operation: "globalAction";
      action: string;
      params?: Record<string, unknown>;
    };

export class GadgetClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly validationErrors: { apiIdentifier: string; message: string }[];

  constructor(
    message: string,
    code: string,
    status: number,
    validationErrors: { apiIdentifier: string; message: string }[] = []
  ) {
    super(message);
    this.name = "GadgetClientError";
    this.code = code;
    this.status = status;
    this.validationErrors = validationErrors;
  }
}

/** The App Bridge session token for the next request. */
export const sessionToken = async (): Promise<string> => {
  if (!window.shopify) {
    throw new GadgetClientError(
      "App Bridge is not loaded; open the app from the Shopify admin",
      "GGT_UNAUTHENTICATED",
      401
    );
  }
  return window.shopify.idToken();
};

/**
 * What identifies the next request. Inside the Shopify admin the App Bridge
 * session token; outside it nothing is added, because the browser sends the
 * session cookie by itself (cloudflare-bridge/web/standalone.ts).
 */
export const authorizationHeaders = async (): Promise<
  Record<string, string>
> =>
  isStandalone() ? {} : { authorization: `Bearer ${await sessionToken()}` };

/**
 * Outside the Shopify admin a 401 means the session cookie ran out: loading
 * the page again shows the sign-in.
 */
export const signInAgainIfSignedOut = (status: number): void => {
  if (status === 401 && isStandalone()) window.location.reload();
};

/** The request as it is sent: files in an action's params made JSON. */
const withEncodedFiles = async (
  request: GadgetRequest
): Promise<GadgetRequest> => {
  if (request.operation !== "action" && request.operation !== "globalAction") {
    return request;
  }
  try {
    const params = await encodeFiles(request.params);
    return params === request.params
      ? request
      : { ...request, params: params as Record<string, unknown> };
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      throw new GadgetClientError(error.message, "GGT_INVALID_REQUEST", 413);
    }
    throw error;
  }
};

export async function callGadget<Result = unknown>(
  rawRequest: GadgetRequest
): Promise<Result> {
  const request = await withEncodedFiles(rawRequest);
  const response = await fetch("/api/gadget", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await authorizationHeaders()),
    },
    body: JSON.stringify(request),
  });
  signInAgainIfSignedOut(response.status);
  const text = await response.text();
  let body: {
    data?: Result;
    error?: {
      code?: string;
      message?: string;
      validationErrors?: { apiIdentifier: string; message: string }[];
    };
  } = {};
  try {
    body = reviveMarkedDates(JSON.parse(text)) as typeof body;
  } catch {
    body = {};
  }
  if (!response.ok || body.error) {
    throw new GadgetClientError(
      body.error?.message ?? `Request failed with HTTP ${response.status}`,
      body.error?.code ?? "GGT_NETWORK_ERROR",
      response.status,
      body.error?.validationErrors
    );
  }
  return withRecordMethods(request.operation, body.data) as Result;
}

/**
 * The previous client handed out records with a `toJSON()` that gives their
 * plain fields (the admin app calls it on option records); the records here
 * are plain objects already, so it returns a shallow copy. Dates stay `Date`
 * objects in it. Not enumerable: spreads and `JSON.stringify` see only the
 * fields.
 */
const toPlainFields = function (this: Record<string, unknown>) {
  return { ...this };
};

const withToJSON = (record: unknown): void => {
  if (record && typeof record === "object" && !Array.isArray(record)) {
    Object.defineProperty(record, "toJSON", {
      value: toPlainFields,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
};

/** Give the records an answer carries the previous client's `toJSON()`. */
const withRecordMethods = (
  operation: GadgetRequest["operation"],
  data: unknown
): unknown => {
  if (operation === "globalAction") return data;
  if (operation === "findMany") {
    const records = (data as { records?: unknown[] } | undefined)?.records;
    records?.forEach(withToJSON);
    return data;
  }
  withToJSON(data);
  return data;
};
