// better-auth's own endpoints, under `/api/better-auth` (not `/api/auth`,
// where the staff sign-in through Shopify lives).
//
// Only the endpoints a person needs are open: signing in with an email
// address and a password, signing out, changing one's own password, and an
// admin acting as another account. better-auth and its plugins bring many
// more (signing up, listing, creating and removing accounts, setting roles,
// making keys); the admin plugin's admin is an admin of every account, and
// the database holds the accounts of several shops, so those stay closed.
// What an admin of one shop may do is in accountRoutes.ts instead.
//
// The admin plugin takes a signed-in session only, read from the database on
// every call; an API key is not one.
//
// A deployment without `BETTER_AUTH_SECRET` answers 404 for all of them.

import { Hono } from "hono";

import { BETTER_AUTH_BASE_PATH, createAuth } from "../lib/auth/createAuth";

/** Paths below the base path that are passed on to better-auth. */
const OPEN_PATHS: ReadonlySet<string> = new Set([
  // Sign in with an email address and a password; limited to a few tries a
  // minute per caller address (createAuth.ts).
  "/sign-in/email",
  "/sign-out",
  // A signed-in person replaces their own password, naming the current one.
  "/change-password",
  // Who the request's session stands for.
  "/get-session",
  // Admin plugin: start and end acting as another account of the same shop.
  "/admin/impersonate-user",
  "/admin/stop-impersonating",
]);

export const betterAuthRoutes = new Hono<{ Bindings: Env }>();

betterAuthRoutes.on(
  ["GET", "POST"],
  `${BETTER_AUTH_BASE_PATH}/*`,
  async (context) => {
    const auth = createAuth(context.env, context.req.url);
    // The path as better-auth's own router reads it (undecoded), so the
    // check and the routing can never disagree about which endpoint is meant.
    const path = new URL(context.req.url).pathname.slice(
      BETTER_AUTH_BASE_PATH.length
    );
    if (!auth || !OPEN_PATHS.has(path)) {
      return context.json({ error: "NOT_FOUND" }, 404);
    }
    return auth.handler(context.req.raw);
  }
);
