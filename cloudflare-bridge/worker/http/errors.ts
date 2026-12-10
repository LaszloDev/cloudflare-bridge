// What an error may tell the browser and the logs.
//
// A failed Drizzle statement carries its SQL and bound values in its message
// ("Failed query: … params: …"); for a write to `shopify_credentials` those
// values are the shop's access and refresh tokens. Shopify's OAuth errors
// carry upstream detail. Neither reaches a response or a log line: the
// browser gets a generic message and a reference that matches the log line.

import { reportError } from "../lib/sentry";

const QUERY_ERROR_MARKER = "Failed query:";

const isQueryError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "DrizzleQueryError" ||
    error.message.includes(QUERY_ERROR_MARKER));

const TOKEN_ERROR_NAMES = new Set([
  "ShopifyTokenError",
  "MissingShopCredentialsError",
]);

/** A message safe to show the user, or null when only a generic one is. */
export const publicMessageOf = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  if (isQueryError(error)) return null;
  if (TOKEN_ERROR_NAMES.has(error.name)) {
    return "The app's access to the shop is not authorized; reload the app from the Shopify admin";
  }
  return error.message;
};

/** The part of an error that may be logged. */
const loggableMessageOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  if (isQueryError(error)) {
    // The driver's own error names the problem without the bound values.
    const cause = (error as { cause?: unknown }).cause;
    return `database statement failed: ${
      cause instanceof Error ? cause.message : "no detail"
    }`;
  }
  return `${error.name}: ${error.message}`;
};

/** Log a failure under a fresh reference and return that reference. */
export const logServerError = (label: string, error: unknown): string => {
  const reference = crypto.randomUUID();
  console.error(`${label} [${reference}] ${loggableMessageOf(error)}`);
  reportError(error, { source: "request", tags: { label, reference } });
  return reference;
};
