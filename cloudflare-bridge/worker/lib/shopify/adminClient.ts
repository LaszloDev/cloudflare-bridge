// The Admin GraphQL client behind `connections.shopify.current`: Shopify's
// library client with the shop's stored offline token. Like the previous
// platform's client, `graphql()` resolves with the response `data`, throws on
// GraphQL errors, and retries what Shopify asks to retry: cost throttling
// (`THROTTLED`, answered with HTTP 200), HTTP 429 and 5xx. The library itself
// retries only 429 and 503, without backoff, so the retries happen here.

import {
  GraphqlQueryError,
  HttpRequestError,
  HttpResponseError,
  Session,
} from "@shopify/shopify-api";

import type { Database } from "../../db/client";
import type {
  ShopifyClient,
  ShopifyClientFactory,
} from "../../runtime/connections";
import {
  accessForShop,
  deleteCredentials,
  MissingShopCredentialsError,
  type ShopAccess,
} from "./credentials";
import {
  shopifyAppConfigOf,
  shopifyFor,
  type ShopifyAppConfig,
} from "./shopifyApi";

export class ShopifyGraphqlError extends Error {
  constructor(
    message: string,
    readonly errors: unknown,
    readonly status: number
  ) {
    super(message);
    this.name = "ShopifyGraphqlError";
  }
}

type GraphqlError = { message?: string; extensions?: { code?: string } };

/** Attempts per call, the first included. */
const MAXIMUM_ATTEMPTS = 4;
const BASE_DELAY_MILLISECONDS = 1000;
const MAXIMUM_DELAY_MILLISECONDS = 10_000;

const retryDelay = (attempt: number, retryAfterSeconds?: number) => {
  const delay =
    retryAfterSeconds !== undefined &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : BASE_DELAY_MILLISECONDS * 2 ** (attempt - 1);
  return Math.min(delay, MAXIMUM_DELAY_MILLISECONDS);
};

const wait = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const graphqlErrorsOf = (error: GraphqlQueryError): GraphqlError[] => {
  const errors = (error.body as { errors?: { graphQLErrors?: unknown } })
    ?.errors?.graphQLErrors;
  return Array.isArray(errors) ? (errors as GraphqlError[]) : [];
};

export async function adminGraphql<Data>(
  access: ShopAccess,
  config: ShopifyAppConfig,
  query: string,
  variables?: Record<string, unknown>,
  options: {
    waitBetweenAttempts?: (milliseconds: number) => Promise<unknown>;
  } = {}
): Promise<Data> {
  const pause = options.waitBetweenAttempts ?? wait;
  const shopify = shopifyFor(config);
  const client = new shopify.clients.Graphql({
    session: new Session({
      id: `offline_${access.shopDomain}`,
      shop: access.shopDomain,
      state: "",
      isOnline: false,
      accessToken: access.accessToken,
    }),
  });

  for (let attempt = 1; ; attempt += 1) {
    const attemptsLeft = attempt < MAXIMUM_ATTEMPTS;
    try {
      const response = await client.request<Data>(query, {
        variables,
        retries: 0,
      });
      return response.data as Data;
    } catch (error) {
      if (error instanceof GraphqlQueryError) {
        const errors = graphqlErrorsOf(error);
        if (
          attemptsLeft &&
          errors.some(
            (graphqlError) => graphqlError.extensions?.code === "THROTTLED"
          )
        ) {
          await pause(retryDelay(attempt));
          continue;
        }
        const messages = errors
          .map((graphqlError) => graphqlError.message ?? "unknown error")
          .join("; ");
        throw new ShopifyGraphqlError(
          `GraphQL errors: ${messages || error.message}`,
          errors,
          200
        );
      }
      if (error instanceof HttpResponseError) {
        const status = error.response.code;
        if (attemptsLeft && (status === 429 || status >= 500)) {
          const retryAfter = (error as { retryAfter?: number }).retryAfter;
          await pause(retryDelay(attempt, retryAfter));
          continue;
        }
        throw new ShopifyGraphqlError(
          `Shopify Admin API answered HTTP ${status}`,
          error.response.body,
          status
        );
      }
      if (error instanceof HttpRequestError && attemptsLeft) {
        // No response at all (network failure).
        await pause(retryDelay(attempt));
        continue;
      }
      throw error;
    }
  }
}

export type RestPage<Body> = {
  body: Body;
  /** Cursor of the next page (the `page_info` of Shopify's `Link` header). */
  nextPageInfo: string | undefined;
};

const nextPageInfoOf = (linkHeader: string | null): string | undefined => {
  for (const link of (linkHeader ?? "").split(",")) {
    if (!/rel="next"/.test(link)) continue;
    const url = /<([^>]+)>/.exec(link)?.[1];
    const pageInfo = url ? new URL(url).searchParams.get("page_info") : null;
    if (pageInfo) return pageInfo;
  }
  return undefined;
};

/**
 * GET a REST Admin API resource (`orders.json`). The REST API answers in the
 * shape webhooks deliver, which is why the sync from Shopify reads it.
 * Retries what Shopify asks to retry: HTTP 429 and 5xx.
 */
export async function adminRestGet<Body>(
  access: ShopAccess,
  config: ShopifyAppConfig,
  path: string,
  query: Record<string, string> = {},
  options: {
    waitBetweenAttempts?: (milliseconds: number) => Promise<unknown>;
  } = {}
): Promise<RestPage<Body>> {
  const pause = options.waitBetweenAttempts ?? wait;
  const url = new URL(
    `https://${access.shopDomain}/admin/api/${config.apiVersion}/${path}`
  );
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  for (let attempt = 1; ; attempt += 1) {
    const attemptsLeft = attempt < MAXIMUM_ATTEMPTS;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          "X-Shopify-Access-Token": access.accessToken,
          Accept: "application/json",
        },
      });
    } catch (error) {
      if (!attemptsLeft) throw error;
      await pause(retryDelay(attempt));
      continue;
    }
    if (response.ok) {
      return {
        body: (await response.json()) as Body,
        nextPageInfo: nextPageInfoOf(response.headers.get("Link")),
      };
    }
    const failureBody = await response.text();
    if (attemptsLeft && (response.status === 429 || response.status >= 500)) {
      await pause(
        retryDelay(attempt, Number(response.headers.get("Retry-After")))
      );
      continue;
    }
    throw new ShopifyGraphqlError(
      `Shopify Admin API answered HTTP ${response.status} for ${path}`,
      failureBody.slice(0, 2000),
      response.status
    );
  }
}

export const createAdminClientFactory =
  (env: Env, database: Database): ShopifyClientFactory =>
  (shopId): ShopifyClient => {
    const call = async <Result>(
      run: (access: ShopAccess, config: ShopifyAppConfig) => Promise<Result>
    ): Promise<Result> => {
      const config = shopifyAppConfigOf(env);
      if (!config) {
        throw new Error(
          "SHOPIFY_API_SECRET is not set in this environment; the Admin API cannot be reached"
        );
      }
      const access = await accessForShop(env, database, shopId);
      try {
        return await run(access, config);
      } catch (error) {
        // 401: Shopify revoked the token (uninstall, reinstall). Forget it so
        // the next app open exchanges a new one.
        if (error instanceof ShopifyGraphqlError && error.status === 401) {
          await deleteCredentials(database, config.apiKey, access.shopDomain);
          throw new MissingShopCredentialsError(shopId);
        }
        throw error;
      }
    };
    return {
      graphql: <Data>(query: string, variables?: Record<string, unknown>) =>
        call((access, config) =>
          adminGraphql<Data>(access, config, query, variables)
        ),
      restGet: <Body>(path: string, query?: Record<string, string>) =>
        call((access, config) =>
          adminRestGet<Body>(access, config, path, query)
        ),
    };
  };
