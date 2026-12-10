// `/api/accounts`: the accounts of the signed-in shop (cloudflare-bridge/worker/lib/auth/).
//
//   GET    /api/accounts/me                       → the caller's own account
//   GET    /api/accounts                          → every account of the shop
//   POST   /api/accounts                          → a person without a Shopify
//                                                   staff account: email, name,
//                                                   password
//   POST   /api/accounts/staff                    → accounts for the shop's
//                                                   stored staff members that
//                                                   have none yet
//   PATCH  /api/accounts/:id                      → name, role, banned, password
//   GET    /api/accounts/:id/api-keys             → the account's keys
//   POST   /api/accounts/:id/api-keys             → a new key (shown once)
//   DELETE /api/accounts/:id/api-keys/:apiKeyId   → revoke a key
//
// The caller is identified like every caller of the app's API (session.ts).
// All but `/me` take an admin: an account of this shop with the admin role.
// The shop is always the caller's own; an account of another shop answers
// 404, as if it did not exist.
//
// A deployment without `BETTER_AUTH_SECRET` answers 404 for all of them.

import { settings } from "bridge-app/settings";
import { Hono, type Context, type Next } from "hono";
import { z } from "zod";

import { openDatabase } from "../db/client";
import {
  AccountError,
  changeAccount,
  createManualAccount,
  ensureStaffAccount,
  findAccountOfShop,
  findAccountOfStaffMember,
  issueApiKey,
  listAccountsOfShop,
  listApiKeysOfAccount,
  MAX_API_KEY_DAYS,
  revokeApiKey,
  type Account,
} from "../lib/auth/accounts";
import {
  ADMIN_ROLE,
  API_KEY_HEADER,
  createAuth,
  isApiKeyAuthOn,
  USER_ROLE,
} from "../lib/auth/createAuth";
import { workerLogger } from "../runtime/logger";
import { requireShopifySession, type AdminEnvironment } from "./session";

type AccountEnvironment = {
  Bindings: Env;
  Variables: AdminEnvironment["Variables"] & {
    /** The caller's own account; null when they have none. */
    callerAccount: Account | null;
  };
};
type AccountContext = Context<AccountEnvironment>;

/** A key lasts this long when the request names no life. */
const DEFAULT_API_KEY_DAYS = 90;

const roleSchema = z.enum([ADMIN_ROLE, USER_ROLE]);

const newAccountSchema = z
  .object({
    email: z.string().trim().email(),
    name: z.string().trim().min(1).max(200),
    password: z.string(),
    role: roleSchema.default(USER_ROLE),
  })
  .strict();

const accountChangesSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    role: roleSchema.optional(),
    banned: z.boolean().optional(),
    password: z.string().optional(),
  })
  .strict()
  .refine((changes) => Object.keys(changes).length > 0);

const newApiKeySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    expiresInDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_API_KEY_DAYS)
      .default(DEFAULT_API_KEY_DAYS),
  })
  .strict();

const ACCOUNT_ERROR_STATUS = {
  EMAIL_TAKEN: 409,
  RESERVED_EMAIL: 400,
  INVALID_PASSWORD: 400,
  SERVICE_ACCOUNT: 400,
  OWN_ACCOUNT: 400,
} as const;

const accountErrorResponse = (context: AccountContext, error: unknown) => {
  if (!(error instanceof AccountError)) throw error;
  return context.json(
    { error: error.code, message: error.message },
    ACCOUNT_ERROR_STATUS[error.code]
  );
};

const jsonBodyOf = (context: AccountContext): Promise<unknown> =>
  context.req.json().catch(() => undefined);

export const accountRoutes = new Hono<AccountEnvironment>();

accountRoutes.use("*", async (context: AccountContext, next: Next) => {
  if (!isApiKeyAuthOn(context.env)) {
    return context.json({ error: "NOT_FOUND" }, 404);
  }
  await next();
});
accountRoutes.use("*", requireShopifySession);
accountRoutes.use("*", async (context: AccountContext, next: Next) => {
  const userId = context.get("userId");
  context.set(
    "callerAccount",
    userId
      ? await findAccountOfStaffMember(
          openDatabase(context.env),
          context.get("shopId"),
          userId
        )
      : null
  );
  await next();
});

accountRoutes.get("/me", (context: AccountContext) =>
  context.json({ account: context.get("callerAccount") })
);

/** Everything below is for an admin of the shop. */
accountRoutes.use("*", async (context: AccountContext, next: Next) => {
  const callerAccount = context.get("callerAccount");
  if (!callerAccount || callerAccount.banned) {
    return context.json({ error: "FORBIDDEN" }, 403);
  }
  if (callerAccount.role !== ADMIN_ROLE) {
    return context.json({ error: "FORBIDDEN" }, 403);
  }
  await next();
});

const adminOf = (context: AccountContext): Account =>
  context.get("callerAccount")!;

/** The account a path names, when it is one of the caller's shop. */
const accountOfPath = (context: AccountContext): Promise<Account | null> =>
  findAccountOfShop(
    openDatabase(context.env),
    context.get("shopId"),
    context.req.param("id") ?? ""
  );

accountRoutes.get("/", async (context: AccountContext) =>
  context.json({
    accounts: await listAccountsOfShop(
      openDatabase(context.env),
      context.get("shopId")
    ),
  })
);

accountRoutes.post("/", async (context: AccountContext) => {
  const parsed = newAccountSchema.safeParse(await jsonBodyOf(context));
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const auth = createAuth(context.env, context.req.url)!;
  try {
    const account = await createManualAccount(
      context.env,
      context.req.raw,
      auth,
      { shopId: context.get("shopId"), ...parsed.data }
    );
    workerLogger.info(
      {
        shopId: account.shopId,
        accountId: account.id,
        role: account.role,
        byAccountId: adminOf(context).id,
      },
      "Account created"
    );
    return context.json({ account }, 201);
  } catch (error) {
    return accountErrorResponse(context, error);
  }
});

accountRoutes.post("/staff", async (context: AccountContext) => {
  const shopId = context.get("shopId");
  const database = openDatabase(context.env);
  // Shopify's staff members only: the people added by hand belong to
  // accounts made here and already have one.
  const staffMembers = await settings.staff.shopifyStaffOfShop(
    database,
    shopId
  );
  let created = 0;
  for (const staffMember of staffMembers) {
    const existing = await findAccountOfStaffMember(
      database,
      shopId,
      staffMember.id
    );
    const account = await ensureStaffAccount(context.env, {
      shopId,
      shopifyUserId: staffMember.id,
      email: staffMember.email,
      name:
        [staffMember.firstName, staffMember.lastName]
          .filter((part): part is string => Boolean(part))
          .join(" ") || null,
    });
    if (!existing && account) created += 1;
  }
  workerLogger.info(
    { shopId, created, byAccountId: adminOf(context).id },
    "Staff accounts created"
  );
  return context.json({ staffMembers: staffMembers.length, created });
});

accountRoutes.patch("/:id", async (context: AccountContext) => {
  const parsed = accountChangesSchema.safeParse(await jsonBodyOf(context));
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const account = await accountOfPath(context);
  if (!account) return context.json({ error: "NOT_FOUND" }, 404);
  const auth = createAuth(context.env, context.req.url)!;
  try {
    const changed = await changeAccount(
      context.env,
      auth,
      adminOf(context),
      account,
      parsed.data
    );
    workerLogger.info(
      {
        shopId: account.shopId,
        accountId: account.id,
        // What changed, never the new password.
        changed: Object.keys(parsed.data),
        byAccountId: adminOf(context).id,
      },
      "Account changed"
    );
    return context.json({ account: changed });
  } catch (error) {
    return accountErrorResponse(context, error);
  }
});

accountRoutes.get("/:id/api-keys", async (context: AccountContext) => {
  const account = await accountOfPath(context);
  if (!account) return context.json({ error: "NOT_FOUND" }, 404);
  return context.json({
    apiKeys: await listApiKeysOfAccount(openDatabase(context.env), account.id),
  });
});

accountRoutes.post("/:id/api-keys", async (context: AccountContext) => {
  const parsed = newApiKeySchema.safeParse(await jsonBodyOf(context));
  if (!parsed.success) return context.json({ error: "INVALID_BODY" }, 400);
  const account = await accountOfPath(context);
  if (!account) return context.json({ error: "NOT_FOUND" }, 404);
  try {
    const issued = await issueApiKey(
      context.env,
      context.req.raw,
      account,
      parsed.data
    );
    if (!issued) return context.json({ error: "NOT_FOUND" }, 404);
    // Names the key by its id; the key itself is never logged.
    workerLogger.info(
      {
        shopId: account.shopId,
        accountId: account.id,
        apiKeyId: issued.id,
        expiresAt: issued.expiresAt?.toISOString() ?? null,
        byAccountId: adminOf(context).id,
      },
      "API key issued"
    );
    return context.json(
      {
        apiKey: issued.apiKey,
        id: issued.id,
        headerName: API_KEY_HEADER,
        accountId: account.id,
        expiresAt: issued.expiresAt?.toISOString() ?? null,
      },
      // The answer carries a secret: no cache may keep it.
      201,
      { "cache-control": "no-store" }
    );
  } catch (error) {
    return accountErrorResponse(context, error);
  }
});

accountRoutes.delete(
  "/:id/api-keys/:apiKeyId",
  async (context: AccountContext) => {
    const account = await accountOfPath(context);
    if (!account) return context.json({ error: "NOT_FOUND" }, 404);
    const revoked = await revokeApiKey(
      openDatabase(context.env),
      account.id,
      context.req.param("apiKeyId") ?? ""
    );
    if (!revoked) return context.json({ error: "NOT_FOUND" }, 404);
    workerLogger.info(
      {
        shopId: account.shopId,
        accountId: account.id,
        apiKeyId: context.req.param("apiKeyId"),
        byAccountId: adminOf(context).id,
      },
      "API key revoked"
    );
    return context.json({ revoked: true });
  }
);
