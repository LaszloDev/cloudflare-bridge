// Sign-in for the admin app opened outside the Shopify admin (its own
// address in a browser tab). Inside the admin, App Bridge session tokens
// identify shop and staff member (session.ts); here a staff member signs in
// through Shopify and gets a session cookie.
//
//   GET  /api/auth/shopify/login?shop=<shop>   → redirect to Shopify's login
//   GET  /api/auth/shopify/callback            → Shopify's redirect back
//   POST /api/auth/logout                      → forget the session
//
// Only a shop that already installed the app in this environment can sign
// in: installation and the offline token still come from opening the app in
// the Shopify admin (authorizeShop.ts).

import { bridgeConfig } from "bridge-app/bridge.config.mts";
import { settings } from "bridge-app/settings";

import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { openDatabase } from "../db/client";
import { provisionStaffAccount } from "../lib/auth/staffAccount";
import { findCredentialsByDomain } from "../lib/shopify/credentials";
import { isMyshopifyDomain } from "../lib/shopify/sessionToken";
import { shopifyAppConfigOf } from "../lib/shopify/shopifyApi";
import {
  isSignedByShopify,
  staffMemberForCode,
  staffSignInUrl,
  StaffSignInError,
  type SignedInStaffMember,
} from "../lib/shopify/staffSignIn";
import {
  sealStandaloneSession,
  STANDALONE_SESSION_COOKIE,
  STANDALONE_SESSION_MAX_SECONDS,
} from "../lib/shopify/standaloneSession";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../runtime/runtime";
import { runInScope } from "../runtime/scope";
import { logServerError } from "./errors";

export const STAFF_SIGN_IN_PATH = "/api/auth/shopify/login";
export const STAFF_SIGN_IN_CALLBACK_PATH = "/api/auth/shopify/callback";
export const SIGN_OUT_PATH = "/api/auth/logout";

/** Holds the `state` of a sign-in between the redirect out and back. */
const SIGN_IN_STATE_COOKIE = `__Host-${bridgeConfig.slug}-sign-in`;
const SIGN_IN_STATE_MAX_SECONDS = 10 * 60;

type AuthContext = Context<{ Bindings: Env }>;

/** `my-store` and `my-store.myshopify.com` both name the shop. */
export const shopDomainOf = (input: string | undefined): string | null => {
  const trimmed = (input ?? "").trim().toLowerCase();
  if (!trimmed) return null;
  const shopDomain = trimmed.includes(".")
    ? trimmed
    : `${trimmed}.myshopify.com`;
  return isMyshopifyDomain(shopDomain) ? shopDomain : null;
};

/**
 * The address Shopify sends the staff member back to. Shopify accepts only
 * addresses listed in the app's configuration (`redirect_urls`), so it is
 * the environment's one app address (`APP_URL`), whatever host the request
 * came in on; the request's own origin only where none is set (local runs).
 */
const appOriginOf = (context: AuthContext): string =>
  context.env.APP_URL
    ? new URL(context.env.APP_URL).origin
    : new URL(context.req.url).origin;

const randomState = (): string =>
  [...crypto.getRandomValues(new Uint8Array(24))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const sameText = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
};

/**
 * Write what Shopify said about the person to their staff record, so the
 * record has a name from the first sign-in on.
 */
async function rememberStaffMember(
  env: Env,
  request: Request,
  shopId: string,
  staffMember: SignedInStaffMember
): Promise<void> {
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime, { shopId, request });
  await runInScope(scope, () =>
    settings.staff.remember(scope.api, shopId, staffMember.userId, {
      email: staffMember.email || undefined,
      firstName: staffMember.firstName || undefined,
      lastName: staffMember.lastName || undefined,
    })
  );
}

export const standaloneAuthRoutes = new Hono<{ Bindings: Env }>();

standaloneAuthRoutes.get(STAFF_SIGN_IN_PATH, async (context: AuthContext) => {
  const appCredentials = shopifyAppConfigOf(context.env);
  if (!appCredentials) {
    return context.text("This environment carries no Shopify app", 503);
  }
  const shopDomain = shopDomainOf(context.req.query("shop"));
  if (!shopDomain) {
    return context.text(
      "Name the shop to sign in to: ?shop=<name>.myshopify.com",
      400
    );
  }
  const stored = await findCredentialsByDomain(
    openDatabase(context.env),
    appCredentials.apiKey,
    shopDomain
  );
  if (!stored) {
    return context.text(
      "The app is not installed for this shop here. Open it once from the Shopify admin.",
      404
    );
  }

  const state = randomState();
  setCookie(context, SIGN_IN_STATE_COOKIE, `${state}.${shopDomain}`, {
    path: "/",
    secure: true,
    httpOnly: true,
    // Lax: the cookie must come back on Shopify's redirect to the callback.
    sameSite: "Lax",
    maxAge: SIGN_IN_STATE_MAX_SECONDS,
  });
  return context.redirect(
    staffSignInUrl({
      shopDomain,
      apiKey: appCredentials.apiKey,
      redirectUrl: `${appOriginOf(context)}${STAFF_SIGN_IN_CALLBACK_PATH}`,
      state,
    })
  );
});

standaloneAuthRoutes.get(
  STAFF_SIGN_IN_CALLBACK_PATH,
  async (context: AuthContext) => {
    const appCredentials = shopifyAppConfigOf(context.env);
    if (!appCredentials) {
      return context.text("This environment carries no Shopify app", 503);
    }
    const url = new URL(context.req.url);
    const expected = getCookie(context, SIGN_IN_STATE_COOKIE) ?? "";
    deleteCookie(context, SIGN_IN_STATE_COOKIE, { path: "/", secure: true });

    const shopDomain = shopDomainOf(url.searchParams.get("shop") ?? undefined);
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (
      !shopDomain ||
      !state ||
      !code ||
      !sameText(expected, `${state}.${shopDomain}`) ||
      !(await isSignedByShopify(url.searchParams, appCredentials))
    ) {
      return context.text(
        "This sign-in is not valid or has expired. Start again.",
        400
      );
    }

    const stored = await findCredentialsByDomain(
      openDatabase(context.env),
      appCredentials.apiKey,
      shopDomain
    );
    if (!stored) {
      return context.text(
        "The app is not installed for this shop here. Open it once from the Shopify admin.",
        404
      );
    }

    let staffMember: SignedInStaffMember;
    try {
      staffMember = await staffMemberForCode(appCredentials, shopDomain, code);
    } catch (error) {
      const reference = logServerError("Staff sign-in failed", error);
      const reason =
        error instanceof StaffSignInError ? error.message : "Sign-in failed";
      return context.text(`${reason} (reference ${reference})`, 502);
    }

    try {
      await rememberStaffMember(
        context.env,
        context.req.raw,
        stored.shopId,
        staffMember
      );
    } catch (error) {
      // The name is filled in by the nightly staff list too; a failure here
      // must not keep the person out.
      logServerError("Staff member could not be stored at sign-in", error);
    }
    try {
      // The person's account (cloudflare-bridge/worker/lib/auth/accounts.ts), made or brought
      // up to date with what Shopify just said about them.
      await provisionStaffAccount(context.env, context.req.raw, {
        shopId: stored.shopId,
        shopifyUserId: staffMember.userId,
        email: staffMember.email,
        firstName: staffMember.firstName,
        lastName: staffMember.lastName,
      });
    } catch (error) {
      // The account is made at the next sign-in too.
      logServerError("Account could not be stored at sign-in", error);
    }

    const lifetimeSeconds = Math.min(
      staffMember.expiresInSeconds || STANDALONE_SESSION_MAX_SECONDS,
      STANDALONE_SESSION_MAX_SECONDS
    );
    setCookie(
      context,
      STANDALONE_SESSION_COOKIE,
      await sealStandaloneSession(
        {
          shopDomain,
          userId: staffMember.userId,
          apiKey: appCredentials.apiKey,
          expiresAt: Math.floor(Date.now() / 1000) + lifetimeSeconds,
        },
        appCredentials.apiSecret
      ),
      {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
        maxAge: lifetimeSeconds,
      }
    );
    // To the app's own address without Shopify's parameters: App Bridge is
    // not part of the standalone page (adminPage.ts).
    return context.redirect("/");
  }
);

standaloneAuthRoutes.post(SIGN_OUT_PATH, (context: AuthContext) => {
  // Only the app's own page may sign someone out.
  if (context.req.header("origin") !== new URL(context.req.url).origin) {
    return context.json({ error: "FORBIDDEN" }, 403);
  }
  deleteCookie(context, STANDALONE_SESSION_COOKIE, { path: "/", secure: true });
  return context.json({ signedOut: true });
});
