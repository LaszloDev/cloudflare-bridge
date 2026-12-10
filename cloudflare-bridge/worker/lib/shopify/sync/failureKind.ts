// Tells a failed read of the Admin API that may pass on a later try from a
// refusal that will not change: the sync tries the first again, after a
// delay, and ends at once on the second.

import { HttpRequestError } from "@shopify/shopify-api";

import { ShopifyGraphqlError } from "../adminClient";
import { MissingShopCredentialsError } from "../credentials";
import { ShopifyTokenError } from "../tokenExchange";

/**
 * - `transient`: Shopify asked to come back later or did not answer (HTTP
 *   429, 5xx, cost throttling, a network failure, a timeout)
 * - `permanent`: Shopify refused, and would refuse again (the token is
 *   revoked, a scope is missing, the resource does not exist, the query is
 *   wrong)
 * - `unknown`: anything else
 */
export type FailureKind = "transient" | "permanent" | "unknown";

const isTransientStatus = (status: number): boolean =>
  status === 429 || status >= 500;

const isThrottled = (errors: unknown): boolean =>
  Array.isArray(errors) &&
  errors.some(
    (graphqlError) =>
      (graphqlError as { extensions?: { code?: string } } | null)?.extensions
        ?.code === "THROTTLED"
  );

export const failureKindOf = (error: unknown): FailureKind => {
  if (error instanceof MissingShopCredentialsError) return "permanent";
  if (error instanceof ShopifyGraphqlError) {
    return isTransientStatus(error.status) || isThrottled(error.errors)
      ? "transient"
      : "permanent";
  }
  if (error instanceof ShopifyTokenError) {
    return isTransientStatus(error.status) ? "transient" : "permanent";
  }
  if (error instanceof HttpRequestError) return "transient";
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return "transient";
    }
    // What `fetch` throws when no response arrived.
    if (
      /fetch failed|network|connection (lost|reset|closed)|timed? ?out/i.test(
        error.message
      )
    ) {
      return "transient";
    }
  }
  return "unknown";
};

/** What a permanent refusal means, for the sync record. */
export const refusalReasonOf = (error: unknown): string | undefined => {
  if (error instanceof MissingShopCredentialsError) {
    return "Shopify does not accept the shop's token (the app was uninstalled or the token revoked)";
  }
  if (error instanceof ShopifyGraphqlError) {
    if (error.status === 403) {
      return "Shopify refused the request (HTTP 403): the app lacks a scope, or the shop is not available";
    }
    if (error.status === 404) {
      return "Shopify does not have what was asked for (HTTP 404)";
    }
  }
  return undefined;
};
