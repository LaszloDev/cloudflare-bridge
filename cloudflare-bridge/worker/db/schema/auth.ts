// The tables of better-auth (cloudflare-bridge/worker/lib/auth/createAuth.ts): accounts, their
// sessions, and API keys. Every table name starts with `auth_`, so none
// collides with a model table. The property names are better-auth's field
// names: its Drizzle adapter finds a column by the property, not by the
// column's name in the database. Never exposed through the model API (no
// `<model>Rules` export).
//
// Unlike the model tables these carry REFERENCES constraints: the rows are
// written by better-auth alone, in order, and a deleted account must take its
// sessions with it. A key has no such constraint (the plugin declares none):
// the key of a deleted account stays, and is refused because its account is
// gone (cloudflare-bridge/worker/lib/auth/apiKeySession.ts).

import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" }).notNull();
const updatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" }).notNull();

/**
 * One account: one person (or service user) of one shop. It is bound to the
 * shop and to the `app_shopify_user` row its requests are attributed to
 * (cloudflare-bridge/worker/lib/auth/accounts.ts, serviceUser.ts). A staff member has at most
 * one account per shop.
 */
export const authUser = sqliteTable(
  "auth_user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("email_verified", { mode: "boolean" })
      .notNull()
      .default(false),
    image: text("image"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    // Admin plugin.
    role: text("role"),
    banned: integer("banned", { mode: "boolean" }).default(false),
    banReason: text("ban_reason"),
    banExpires: integer("ban_expires", { mode: "timestamp_ms" }),
    // The app's own fields; no endpoint of better-auth can set them.
    /** The one shop the account acts for: `shopify_shop.id`. */
    shopId: text("shop_id"),
    /** The staff member the account acts as: `app_shopify_user.id`. */
    shopifyUserId: text("shopify_user_id"),
  },
  (table) => [
    index("auth_user_shop_id_idx").on(table.shopId),
    uniqueIndex("auth_user_shop_staff_member_idx").on(
      table.shopId,
      table.shopifyUserId
    ),
  ]
);

export const authSession = sqliteTable(
  "auth_session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    /** Admin plugin: the account of the admin behind an impersonation. */
    impersonatedBy: text("impersonated_by"),
  },
  (table) => [index("auth_session_user_id_idx").on(table.userId)]
);

/** A way an account signs in (a provider, or a password). */
export const authAccount = sqliteTable(
  "auth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("auth_account_user_id_idx").on(table.userId)]
);

export const authVerification = sqliteTable(
  "auth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("auth_verification_identifier_idx").on(table.identifier)]
);

/**
 * API keys. `key` is the SHA-256 hash of the key; the key itself is shown
 * once, when it is made, and stored nowhere. `referenceId` is the owning
 * account (`auth_user.id`).
 */
export const authApiKey = sqliteTable(
  "auth_api_key",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id").notNull(),
    prefix: text("prefix"),
    key: text("key").notNull(),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: integer("last_refill_at", { mode: "timestamp_ms" }),
    enabled: integer("enabled", { mode: "boolean" }).default(true),
    rateLimitEnabled: integer("rate_limit_enabled", {
      mode: "boolean",
    }).default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: integer("last_request", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (table) => [
    index("auth_api_key_config_id_idx").on(table.configId),
    index("auth_api_key_reference_id_idx").on(table.referenceId),
    index("auth_api_key_key_idx").on(table.key),
  ]
);

/**
 * better-auth's rate limit counters: one row per caller address and
 * endpoint. Kept in the database because a Worker keeps no memory between
 * requests.
 */
export const authRateLimit = sqliteTable("auth_rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});
