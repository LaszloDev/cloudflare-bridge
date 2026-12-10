// better-auth on the Worker: the account store. Every person who uses the
// app has one account per shop (accounts.ts); an account can sign in with an
// email address and a password, hold API keys, and be acted as by an admin
// of its shop. It does not replace the two ways Shopify identifies a person
// (the App Bridge session token and the session cookie of a staff sign-in,
// cloudflare-bridge/worker/http/session.ts); those create the person's account on first use.
//
// Its tables (`auth_*`, cloudflare-bridge/worker/db/schema/auth.ts) live in the app's own
// database. An account carries the shop it acts for and the staff member it
// acts as, so a key or a password sign-in resolves to the same
// `{ shopId, userId }` a session token does (accountSession.ts). The shop is
// always the account's, never something a request names.
//
// Everything here depends on the secret `BETTER_AUTH_SECRET`. A deployment
// without it has no accounts, no API keys and none of better-auth's
// endpoints.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

import { apiKey } from "@better-auth/api-key";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
// `minimal`: without the SQL query builder the Drizzle adapter does not use.
import { betterAuth } from "better-auth/minimal";
import { admin } from "better-auth/plugins/admin";
import { inArray } from "drizzle-orm";

import { openDatabase } from "../../db/client";
import {
  authAccount,
  authApiKey,
  authRateLimit,
  authSession,
  authUser,
  authVerification,
} from "bridge-app/db/schema";

/**
 * Where better-auth's endpoints are mounted. Not `/api/auth`: the staff
 * sign-in through Shopify lives there (cloudflare-bridge/worker/http/standaloneAuth.ts).
 */
export const BETTER_AUTH_BASE_PATH = "/api/better-auth";

/** The request header that carries an API key. */
export const API_KEY_HEADER = "x-api-key";

/**
 * The role that manages the accounts of its shop (cloudflare-bridge/worker/http/accountRoutes.ts)
 * and that the admin plugin lets act as another account.
 */
export const ADMIN_ROLE = "admin";

/** The role of every other account. */
export const USER_ROLE = "user";

/** Shortest and longest password an account may have. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

/**
 * How many password sign-ins one caller address may try per minute. The
 * sixth answers 429 until the minute has passed.
 */
const SIGN_IN_ATTEMPTS_PER_MINUTE = 5;

/** True when this deployment has the secret, and with it API-key auth. */
export const isApiKeyAuthOn = (env: Pick<Env, "BETTER_AUTH_SECRET">): boolean =>
  Boolean(env.BETTER_AUTH_SECRET);

/**
 * The address better-auth takes as its own: the environment's one app
 * address, or the request's origin where none is set (local runs).
 */
const baseUrlOf = (env: Env, requestUrl: string): string =>
  env.APP_URL ? new URL(env.APP_URL).origin : new URL(requestUrl).origin;

const buildAuth = (env: Env, requestUrl: string) => {
  const database = openDatabase(env);
  return betterAuth({
    appName: bridgeConfig.title,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: baseUrlOf(env, requestUrl),
    basePath: BETTER_AUTH_BASE_PATH,
    database: drizzleAdapter(database, {
      provider: "sqlite",
      // `transaction` stays at its default, off: D1 has no transactions a
      // Worker can hold open.
      // better-auth's model names, mapped to the `auth_*` tables.
      schema: {
        user: authUser,
        session: authSession,
        account: authAccount,
        verification: authVerification,
        apikey: authApiKey,
        rateLimit: authRateLimit,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // Nobody makes an account for themselves: an account comes from a
      // Shopify sign-in or from an admin of the shop (accounts.ts).
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
    },
    rateLimit: {
      enabled: true,
      // In the database: a Worker keeps no memory between requests.
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: SIGN_IN_ATTEMPTS_PER_MINUTE },
      },
    },
    user: {
      additionalFields: {
        // `input: false`: no endpoint may set or change them. Only the
        // Worker's own code binds an account to a shop (serviceUser.ts).
        shopId: { type: "string", required: false, input: false },
        shopifyUserId: { type: "string", required: false, input: false },
      },
    },
    advanced: {
      cookiePrefix: `${bridgeConfig.slug}-auth`,
      // Cloudflare sets this header itself; a caller cannot choose it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    telemetry: { enabled: false },
    plugins: [
      admin(),
      apiKey({
        defaultPrefix: "cf_",
        // The plugin's default allows ten requests a day per key; a test
        // run makes hundreds.
        rateLimit: { enabled: false },
      }),
    ],
    databaseHooks: {
      session: {
        create: {
          /**
           * The admin plugin knows no shops: its admin may impersonate any
           * account. The database holds the accounts of several shops, so
           * an impersonation is refused unless both accounts belong to the
           * same shop.
           */
          before: async (session) => {
            const impersonatedBy = (session as { impersonatedBy?: unknown })
              .impersonatedBy;
            if (typeof impersonatedBy !== "string") return;
            const accounts = await database
              .select({ id: authUser.id, shopId: authUser.shopId })
              .from(authUser)
              .where(inArray(authUser.id, [impersonatedBy, session.userId]));
            const shopIdOf = (accountId: string) =>
              accounts.find((account) => account.id === accountId)?.shopId ??
              null;
            const adminShopId = shopIdOf(impersonatedBy);
            if (
              adminShopId === null ||
              adminShopId !== shopIdOf(session.userId)
            ) {
              throw new APIError("FORBIDDEN", {
                message: "An account of another shop cannot be impersonated",
              });
            }
          },
        },
      },
    },
  });
};

export type Auth = ReturnType<typeof buildAuth>;

/**
 * better-auth for one request; null where the secret is absent. Built per
 * request, as the database client is: a Worker keeps nothing between
 * requests that it could rely on.
 */
export const createAuth = (env: Env, requestUrl: string): Auth | null =>
  isApiKeyAuthOn(env) ? buildAuth(env, requestUrl) : null;
