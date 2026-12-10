// Authentication of the embedded admin app's API requests.
//
// The browser sends the App Bridge session token as `Authorization: Bearer`.
// `POST /api/shopify/session` (see routes in app.ts) is the first call of
// the app: it verifies the token and, on a shop's first visit, runs the token
// exchange and creates the shop row. Every other admin route uses
// `requireShopifySession`, which only verifies the token and looks up the
// stored shop.
//
// Opened outside the Shopify admin, the app has no session token. A request
// without one is identified by the session cookie of a staff member who
// signed in through Shopify (standaloneAuth.ts). Both ways end in the same
// shop and staff member id.
//
// Two more ways come from the account store (cloudflare-bridge/worker/lib/auth/), in a
// deployment that has `BETTER_AUTH_SECRET`; elsewhere both are ignored:
//
//   - A caller that is not a person in a browser (a test, a script) sends an
//     account's API key in `x-api-key`.
//   - A person who signed in with an email address and a password carries
//     better-auth's session cookie.
//
// Both end in the shop and staff member id of the account.
//
// Scripts and agents on a Preview may also send the Worker secret
// AGENT_API_KEY as `Authorization: Bearer` with the shop in
// `X-Shopify-Shop-Domain` (agentApiKey.ts). Such a request has a shop but no
// staff member; outside a Preview or local dev the key is never accepted.

import type { Context, Next } from "hono";
import { getCookie } from "hono/cookie";

import { openDatabase } from "../db/client";
import {
  isBannedStaffMember,
  openSignedInSession,
} from "../lib/auth/accountSession";
import { openApiKeySession } from "../lib/auth/apiKeySession";
import { API_KEY_HEADER, isApiKeyAuthOn } from "../lib/auth/createAuth";
import { agentSessionOf } from "./agentApiKey";
import { findCredentialsByDomain } from "../lib/shopify/credentials";
import { shopifyAppConfigOf } from "../lib/shopify/shopifyApi";
import {
  verifySessionToken,
  type VerifiedSession,
} from "../lib/shopify/sessionToken";
import {
  openStandaloneSession,
  STANDALONE_SESSION_COOKIE,
} from "../lib/shopify/standaloneSession";

export type ShopifySessionVariables = {
  shopId: string;
  shopDomain: string;
  userId: string | undefined;
  /** "agent" for a request that presented AGENT_API_KEY. */
  actor: "agent" | undefined;
  /** The App Bridge token of the request; none for a cookie or a key. */
  sessionToken: string | undefined;
};

export type AdminEnvironment = {
  Bindings: Env;
  Variables: ShopifySessionVariables;
};

export const bearerTokenOf = (
  authorization: string | undefined
): string | null =>
  authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim() || null
    : null;

export type SessionCheck =
  | {
      ok: true;
      session: VerifiedSession;
      /**
       * Undefined when the request was identified by the session cookie or
       * by an API key or by AGENT_API_KEY.
       */
      sessionToken: string | undefined;
      actor: "agent" | undefined;
    }
  | { ok: false; response: Response };

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A cookie travels with every request the browser makes to this address,
 * also one another site set off. A request that changes something is
 * therefore taken from the cookie only when it names this address as its
 * origin. (A session token needs no such check: a page must read it and add
 * it itself.)
 */
const comesFromOwnPage = (request: Request): boolean => {
  if (READ_ONLY_METHODS.has(request.method)) return true;
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
};

/**
 * Verify the request's API key, its session token or, without either, its
 * session cookie (of a Shopify sign-in, else of a password sign-in); the
 * error response when none holds. With `allowAgentKey`, a Bearer value that
 * is AGENT_API_KEY (agentApiKey.ts) is accepted too.
 */
export async function checkSession<Environment extends { Bindings: Env }>(
  context: Context<Environment>,
  options: { allowAgentKey?: boolean } = {}
): Promise<SessionCheck> {
  if (!context.env.SHOPIFY_API_SECRET || !context.env.SHOPIFY_API_KEY) {
    return {
      ok: false,
      response: context.json(
        {
          error: "NOT_CONFIGURED",
          message: "SHOPIFY_API_SECRET is not set in this environment",
        },
        503
      ),
    };
  }
  // An API key is checked first and alone: a request that names one is that
  // key's service user or nobody, whatever else it carries. (Like a session
  // token it needs no origin check: a caller must add the header itself.)
  const apiKey = context.req.header(API_KEY_HEADER);
  if (apiKey && isApiKeyAuthOn(context.env)) {
    const apiKeySession = await openApiKeySession(
      context.env,
      context.req.url,
      apiKey
    );
    if (!apiKeySession) {
      return {
        ok: false,
        response: context.json({ error: "INVALID_API_KEY" }, 401),
      };
    }
    return {
      ok: true,
      session: {
        shopDomain: apiKeySession.shopDomain,
        userId: apiKeySession.userId,
        sessionId: undefined,
      },
      sessionToken: undefined,
      actor: undefined,
    };
  }
  const sessionToken = bearerTokenOf(context.req.header("authorization"));
  if (!sessionToken) {
    // Both cookies travel by themselves, so both need the origin check.
    const fromOwnPage = comesFromOwnPage(context.req.raw);
    const standaloneSession =
      (fromOwnPage
        ? await openStandaloneSession(
            getCookie(context, STANDALONE_SESSION_COOKIE),
            context.env.SHOPIFY_API_KEY,
            context.env.SHOPIFY_API_SECRET
          )
        : null) ??
      (fromOwnPage && context.req.header("cookie")
        ? await openSignedInSession(context.env, context.req.raw)
        : null);
    if (!standaloneSession) {
      return {
        ok: false,
        response: context.json({ error: "UNAUTHENTICATED" }, 401),
      };
    }
    return {
      ok: true,
      session: {
        shopDomain: standaloneSession.shopDomain,
        userId: standaloneSession.userId,
        sessionId: undefined,
      },
      sessionToken: undefined,
      actor: undefined,
    };
  }
  const agentSession = options.allowAgentKey
    ? await agentSessionOf(
        context.env,
        sessionToken,
        context.req.header("x-shopify-shop-domain")
      )
    : null;
  if (agentSession) {
    return {
      ok: true,
      session: agentSession,
      sessionToken: undefined,
      actor: "agent",
    };
  }
  const session = await verifySessionToken(
    sessionToken,
    context.env.SHOPIFY_API_KEY,
    context.env.SHOPIFY_API_SECRET,
    context.env.SHOPIFY_API_VERSION
  );
  if (!session) {
    return {
      ok: false,
      response: context.json({ error: "INVALID_SESSION" }, 401),
    };
  }
  return { ok: true, session, sessionToken, actor: undefined };
}

/**
 * Guard for admin routes: a valid token or session cookie of a shop already
 * authorized here.
 */
export async function requireShopifySession(
  context: Context<AdminEnvironment>,
  next: Next
) {
  const check = await checkSession(context, { allowAgentKey: true });
  if (!check.ok) return check.response;

  const appCredentials = shopifyAppConfigOf(context.env)!;
  const stored = await findCredentialsByDomain(
    openDatabase(context.env),
    appCredentials.apiKey,
    check.session.shopDomain
  );
  if (!stored) {
    return context.json(
      {
        error: "SHOP_NOT_AUTHORIZED",
        message: "Call POST /api/shopify/session first",
      },
      401
    );
  }

  // A banned account is shut out however the person was identified.
  if (
    await isBannedStaffMember(context.env, stored.shopId, check.session.userId)
  ) {
    return context.json({ error: "ACCOUNT_BANNED" }, 403);
  }

  context.set("shopId", stored.shopId);
  context.set("shopDomain", check.session.shopDomain);
  context.set("userId", check.session.userId);
  context.set("actor", check.actor);
  context.set("sessionToken", check.sessionToken);
  await next();
}
