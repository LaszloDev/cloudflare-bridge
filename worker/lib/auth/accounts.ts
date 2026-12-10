// The accounts of a shop's people (`auth_user`, createAuth.ts): how one comes
// to exist, and what an admin of the shop may do with it.
//
// Every person has one account per shop, bound to the shop and to the
// `app_shopify_user` row their work is attributed to:
//
//   - A Shopify staff member (or collaborator) gets theirs the first time
//     Shopify identifies them here: when they open the app in the Shopify
//     admin, or sign in through Shopify outside it (staffAccount.ts). The
//     staff row's id is the Shopify staff id.
//   - Anyone else gets theirs from an admin of the shop, with an email
//     address and a password. They are no Shopify staff member, so their
//     staff row takes a negative id, which Shopify never hands out.
//
// An account's email address is unique in the database. The database of the
// Previews holds several shops, so the same person can be staff of two of
// them: the first account takes the address, the second gets a placeholder
// address nothing can be sent to and signs in through Shopify only.

import { bridgeConfig } from "bridge-app/bridge.config.mts";
import { settings } from "bridge-app/settings";

import { and, eq, inArray, or, sql } from "drizzle-orm";

import { openDatabase } from "../../db/client";
import {
  authAccount,
  authApiKey,
  authSession,
  authUser,
} from "bridge-app/db/schema";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../runtime/runtime";
import { runInScope } from "../../runtime/scope";
import {
  ADMIN_ROLE,
  createAuth,
  isApiKeyAuthOn,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  USER_ROLE,
  type Auth,
} from "./createAuth";
import { serviceAccountIdOf } from "./serviceUser";

type Database = ReturnType<typeof openDatabase>;

/** Domain of the addresses given to accounts that have no address to use. */
export const PLACEHOLDER_EMAIL_DOMAIN = `accounts.${bridgeConfig.slug}.invalid`;

export const SERVICE_EMAIL_DOMAIN = `service.${bridgeConfig.slug}.invalid`;

export const placeholderEmailOf = (
  shopId: string,
  shopifyUserId: string
): string => `staff-${shopId}-${shopifyUserId}@${PLACEHOLDER_EMAIL_DOMAIN}`;

/** True for an address nothing can be sent to and nobody can sign in with. */
export const isPlaceholderEmail = (email: string): boolean =>
  email.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`) ||
  email.endsWith(`@${SERVICE_EMAIL_DOMAIN}`);

const normalizedEmail = (email: string | null | undefined): string | null => {
  const trimmed = (email ?? "").trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * The addresses of `AUTH_ADMIN_EMAILS` (comma-separated): a staff member
 * whose Shopify address is listed becomes an admin of their shop when their
 * account is made or next seen. It is how the first admin of an environment
 * comes to exist; every later one is named by an admin.
 */
export const adminEmailsOf = (
  env: Pick<Env, "AUTH_ADMIN_EMAILS">
): ReadonlySet<string> =>
  new Set(
    (env.AUTH_ADMIN_EMAILS ?? "")
      .split(",")
      .map((email) => normalizedEmail(email))
      .filter((email): email is string => email !== null)
  );

export type Account = {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  shopId: string;
  /** `app_shopify_user.id` of the person the account acts as. */
  shopifyUserId: string;
};

const accountColumns = {
  id: authUser.id,
  name: authUser.name,
  email: authUser.email,
  role: authUser.role,
  banned: authUser.banned,
  shopId: authUser.shopId,
  shopifyUserId: authUser.shopifyUserId,
};

type AccountRow = {
  id: string;
  name: string;
  email: string;
  role: string | null;
  banned: boolean | null;
  shopId: string | null;
  shopifyUserId: string | null;
};

const accountOf = (accountRow: AccountRow | undefined): Account | null =>
  accountRow && accountRow.shopId && accountRow.shopifyUserId
    ? {
        id: accountRow.id,
        name: accountRow.name,
        email: accountRow.email,
        role: accountRow.role ?? USER_ROLE,
        banned: accountRow.banned === true,
        shopId: accountRow.shopId,
        shopifyUserId: accountRow.shopifyUserId,
      }
    : null;

/** The account of one staff member of one shop. */
export async function findAccountOfStaffMember(
  database: Database,
  shopId: string,
  shopifyUserId: string
): Promise<Account | null> {
  const [accountRow] = await database
    .select(accountColumns)
    .from(authUser)
    .where(
      and(
        eq(authUser.shopId, shopId),
        eq(authUser.shopifyUserId, shopifyUserId)
      )
    )
    .limit(1);
  return accountOf(accountRow);
}

/** An account by its id, when it belongs to the shop. */
export async function findAccountOfShop(
  database: Database,
  shopId: string,
  accountId: string
): Promise<Account | null> {
  const [accountRow] = await database
    .select(accountColumns)
    .from(authUser)
    .where(and(eq(authUser.id, accountId), eq(authUser.shopId, shopId)))
    .limit(1);
  return accountOf(accountRow);
}

const emailIsTaken = async (
  database: Database,
  email: string,
  exceptAccountId?: string
): Promise<boolean> => {
  const [holder] = await database
    .select({ id: authUser.id })
    .from(authUser)
    .where(eq(authUser.email, email))
    .limit(1);
  return holder !== undefined && holder.id !== exceptAccountId;
};

export type StaffMemberDetails = {
  shopId: string;
  /** Shopify staff id: the id of the person's `app_shopify_user` row. */
  shopifyUserId: string;
  /** The person's address at Shopify, when it is known. */
  email: string | null;
  name: string | null;
};

/**
 * The account of a Shopify staff member, made when it is missing. An account
 * that exists takes over a changed name, and the address once Shopify's is
 * known and free. A person whose address is in `AUTH_ADMIN_EMAILS` becomes
 * an admin; nobody loses the role here.
 *
 * Null where the account store is off.
 */
export async function ensureStaffAccount(
  env: Env,
  staffMember: StaffMemberDetails
): Promise<Account | null> {
  if (!isApiKeyAuthOn(env)) return null;
  const database = openDatabase(env);
  const { shopId, shopifyUserId } = staffMember;
  const email = normalizedEmail(staffMember.email);
  const adminEmails = adminEmailsOf(env);
  const now = new Date();

  const existing = await findAccountOfStaffMember(
    database,
    shopId,
    shopifyUserId
  );
  if (existing) {
    const changes: Partial<Pick<Account, "email" | "name" | "role">> = {};
    if (
      email &&
      email !== existing.email &&
      !(await emailIsTaken(database, email, existing.id))
    ) {
      changes.email = email;
    }
    if (staffMember.name && staffMember.name !== existing.name) {
      changes.name = staffMember.name;
    }
    if (
      existing.role !== ADMIN_ROLE &&
      adminEmails.has(email ?? existing.email)
    ) {
      changes.role = ADMIN_ROLE;
    }
    if (Object.keys(changes).length === 0) return existing;
    await database
      .update(authUser)
      .set({
        ...changes,
        ...(changes.email ? { emailVerified: true } : {}),
        updatedAt: now,
      })
      .where(eq(authUser.id, existing.id));
    return { ...existing, ...changes };
  }

  // Two attempts: with the person's address, and with a placeholder when
  // the address was taken between the check and the insert.
  for (const candidate of [email, null]) {
    const hasOwnAddress =
      candidate !== null && !(await emailIsTaken(database, candidate));
    const accountEmail = hasOwnAddress
      ? candidate
      : placeholderEmailOf(shopId, shopifyUserId);
    await database
      .insert(authUser)
      .values({
        id: crypto.randomUUID(),
        name: staffMember.name ?? accountEmail,
        email: accountEmail,
        // Shopify vouches for the address of its own staff account.
        emailVerified: hasOwnAddress,
        createdAt: now,
        updatedAt: now,
        // Shopify's address decides, also when another shop's account
        // holds it and this one got a placeholder.
        role: adminEmails.has(email ?? accountEmail) ? ADMIN_ROLE : USER_ROLE,
        shopId,
        shopifyUserId,
      })
      // Another request may have made the account in the meantime.
      .onConflictDoNothing();
    const created = await findAccountOfStaffMember(
      database,
      shopId,
      shopifyUserId
    );
    if (created) return created;
  }
  return null;
}

export class AccountError extends Error {
  constructor(
    readonly code:
      | "EMAIL_TAKEN"
      | "RESERVED_EMAIL"
      | "INVALID_PASSWORD"
      | "SERVICE_ACCOUNT"
      | "OWN_ACCOUNT",
    message: string
  ) {
    super(message);
    this.name = "AccountError";
  }
}

const assertPasswordLength = (password: string): void => {
  if (
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    throw new AccountError(
      "INVALID_PASSWORD",
      `A password has ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`
    );
  }
};

/**
 * End every session an account has a part in: its own, and those in which
 * it acts as another account (`impersonated_by`).
 */
async function endSessionsOfAccount(
  database: Database,
  accountId: string
): Promise<void> {
  await database
    .delete(authSession)
    .where(
      or(
        eq(authSession.userId, accountId),
        eq(authSession.impersonatedBy, accountId)
      )
    );
}

/**
 * Give an account a password, or replace the one it has. Every session of
 * the account ends: whoever knew the old password is signed out.
 */
export async function setAccountPassword(
  env: Env,
  auth: Auth,
  accountId: string,
  password: string
): Promise<void> {
  assertPasswordLength(password);
  const authContext = await auth.$context;
  const passwordHash = await authContext.password.hash(password);
  // As better-auth stores a password itself: a "credential" sign-in method
  // of the account, named by the account's own id.
  if (await authContext.internalAdapter.findCredentialAccount(accountId)) {
    await authContext.internalAdapter.updatePassword(accountId, passwordHash);
  } else {
    await authContext.internalAdapter.linkAccount({
      userId: accountId,
      providerId: "credential",
      accountId,
      password: passwordHash,
    });
  }
  await endSessionsOfAccount(openDatabase(env), accountId);
}

/** Lowest and highest staff id a person without a Shopify account may get. */
const MANUAL_STAFF_ID_MIN = 1_000_000_000_000;
const MANUAL_STAFF_ID_SPAN = 8_000_000_000_000_000;

/**
 * A staff id for a person who is no Shopify staff member: negative, so it
 * can never be an id Shopify hands out, and far from the service user's
 * (the shop's id with a minus sign).
 */
const newManualStaffId = async (database: Database): Promise<string> => {
  for (;;) {
    // 53 random bits: the most a number holds exactly.
    const [high, low] = crypto.getRandomValues(new Uint32Array(2));
    const offset =
      ((high! % 0x200000) * 0x100000000 + low!) % MANUAL_STAFF_ID_SPAN;
    const staffId = `-${MANUAL_STAFF_ID_MIN + offset}`;
    if (!(await settings.staff.exists(database, staffId))) return staffId;
  }
};

export type NewManualAccount = {
  shopId: string;
  email: string;
  name: string;
  password: string;
  role: typeof ADMIN_ROLE | typeof USER_ROLE;
};

/**
 * An account for a person who is no Shopify staff member of the shop: a
 * staff row their work is attributed to, the account, and its password.
 */
export async function createManualAccount(
  env: Env,
  request: Request,
  auth: Auth,
  newAccount: NewManualAccount
): Promise<Account> {
  assertPasswordLength(newAccount.password);
  const database = openDatabase(env);
  const email = normalizedEmail(newAccount.email)!;
  // The placeholder domains are for the addresses made here; one taken by
  // hand would keep another shop's account from being made.
  if (isPlaceholderEmail(email)) {
    throw new AccountError("RESERVED_EMAIL", "This address cannot be used");
  }
  if (await emailIsTaken(database, email)) {
    throw new AccountError("EMAIL_TAKEN", "An account has this address");
  }

  const staffId = await newManualStaffId(database);
  const [firstName, ...otherNames] = newAccount.name.trim().split(/\s+/);
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime, { shopId: newAccount.shopId, request });
  await runInScope(scope, () =>
    settings.staff.remember(scope.api, newAccount.shopId, staffId, {
      email,
      firstName: firstName ?? null,
      lastName: otherNames.join(" ") || null,
      shopifyStaff: false,
    })
  );

  const accountId = crypto.randomUUID();
  const now = new Date();
  await database.insert(authUser).values({
    id: accountId,
    name: newAccount.name.trim(),
    email,
    emailVerified: false,
    createdAt: now,
    updatedAt: now,
    role: newAccount.role,
    shopId: newAccount.shopId,
    shopifyUserId: staffId,
  });
  await setAccountPassword(env, auth, accountId, newAccount.password);
  return {
    id: accountId,
    name: newAccount.name.trim(),
    email,
    role: newAccount.role,
    banned: false,
    shopId: newAccount.shopId,
    shopifyUserId: staffId,
  };
}

export type AccountChanges = {
  name?: string;
  role?: typeof ADMIN_ROLE | typeof USER_ROLE;
  banned?: boolean;
  password?: string;
};

/**
 * Change an account of the admin's own shop. The service user is left to
 * the hook that makes it, and an admin cannot take their own access away
 * (an environment could end up without any admin).
 */
export async function changeAccount(
  env: Env,
  auth: Auth,
  admin: Account,
  account: Account,
  changes: AccountChanges
): Promise<Account> {
  if (account.id === serviceAccountIdOf(account.shopId)) {
    throw new AccountError(
      "SERVICE_ACCOUNT",
      "The service user is managed by the service-key hook"
    );
  }
  if (
    account.id === admin.id &&
    (changes.banned === true || changes.role === USER_ROLE)
  ) {
    throw new AccountError(
      "OWN_ACCOUNT",
      "An admin cannot ban or demote their own account"
    );
  }
  if (changes.password !== undefined) assertPasswordLength(changes.password);

  const database = openDatabase(env);
  const stored: Partial<Pick<Account, "name" | "role" | "banned">> = {};
  if (changes.name !== undefined) stored.name = changes.name.trim();
  if (changes.role !== undefined) stored.role = changes.role;
  if (changes.banned !== undefined) stored.banned = changes.banned;
  if (Object.keys(stored).length > 0) {
    await database
      .update(authUser)
      .set({ ...stored, updatedAt: new Date() })
      .where(eq(authUser.id, account.id));
  }
  if (changes.password !== undefined) {
    await setAccountPassword(env, auth, account.id, changes.password);
  }
  // A banned account's keys are refused while it is banned
  // (accountSession.ts); its sessions end now. So do those of an admin who
  // is one no longer: a session in which they act as another account would
  // outlast the role.
  if (
    changes.banned === true ||
    (changes.role === USER_ROLE && account.role === ADMIN_ROLE)
  ) {
    await endSessionsOfAccount(database, account.id);
  }
  return { ...account, ...stored };
}

export type ListedAccount = Account & {
  /** True when the account can sign in with a password. */
  hasPassword: boolean;
  apiKeyCount: number;
  /** True for the shop's service user (serviceUser.ts). */
  isServiceUser: boolean;
};

/** Every account of a shop, by name. */
export async function listAccountsOfShop(
  database: Database,
  shopId: string
): Promise<ListedAccount[]> {
  const accountRows = await database
    .select(accountColumns)
    .from(authUser)
    .where(eq(authUser.shopId, shopId))
    .orderBy(authUser.name);
  const accounts = accountRows
    .map((accountRow) => accountOf(accountRow))
    .filter((account): account is Account => account !== null);
  if (accounts.length === 0) return [];

  const accountIds = accounts.map((account) => account.id);
  const withPassword = await database
    .select({ userId: authAccount.userId })
    .from(authAccount)
    .where(
      and(
        inArray(authAccount.userId, accountIds),
        eq(authAccount.providerId, "credential")
      )
    );
  const keyCounts = await database
    .select({
      accountId: authApiKey.referenceId,
      count: sql<number>`count(*)`,
    })
    .from(authApiKey)
    .where(inArray(authApiKey.referenceId, accountIds))
    .groupBy(authApiKey.referenceId);

  const accountsWithPassword = new Set(
    withPassword.map((credential) => credential.userId)
  );
  const keyCountByAccount = new Map(
    keyCounts.map((keyCount) => [keyCount.accountId, keyCount.count])
  );
  return accounts.map((account) => ({
    ...account,
    hasPassword: accountsWithPassword.has(account.id),
    apiKeyCount: keyCountByAccount.get(account.id) ?? 0,
    isServiceUser: account.id === serviceAccountIdOf(shopId),
  }));
}

/** What is shown of a key: never the key itself, which is stored nowhere. */
export type ListedApiKey = {
  id: string;
  name: string | null;
  /** The first characters of the key, to tell keys apart. */
  start: string | null;
  enabled: boolean;
  createdAt: Date;
  expiresAt: Date | null;
  lastRequest: Date | null;
};

export async function listApiKeysOfAccount(
  database: Database,
  accountId: string
): Promise<ListedApiKey[]> {
  const keys = await database
    .select({
      id: authApiKey.id,
      name: authApiKey.name,
      start: authApiKey.start,
      enabled: authApiKey.enabled,
      createdAt: authApiKey.createdAt,
      expiresAt: authApiKey.expiresAt,
      lastRequest: authApiKey.lastRequest,
    })
    .from(authApiKey)
    .where(eq(authApiKey.referenceId, accountId))
    .orderBy(authApiKey.createdAt);
  return keys.map((key) => ({ ...key, enabled: key.enabled !== false }));
}

/** Longest life a key may be given. */
export const MAX_API_KEY_DAYS = 365;

export type IssuedApiKey = {
  /** The key itself. It is stored nowhere and cannot be read again. */
  apiKey: string;
  id: string;
  expiresAt: Date | null;
};

/** A new key of the account. A request with it is that account. */
export async function issueApiKey(
  env: Env,
  request: Request,
  account: Account,
  options: { name: string; expiresInDays: number }
): Promise<IssuedApiKey | null> {
  if (account.id === serviceAccountIdOf(account.shopId)) {
    throw new AccountError(
      "SERVICE_ACCOUNT",
      "The service user is managed by the service-key hook"
    );
  }
  const auth = createAuth(env, request.url);
  if (!auth) return null;
  const created = await auth.api.createApiKey({
    body: {
      userId: account.id,
      name: options.name,
      expiresIn: options.expiresInDays * 24 * 60 * 60,
    },
  });
  return {
    apiKey: created.key,
    id: created.id,
    expiresAt: created.expiresAt ? new Date(created.expiresAt) : null,
  };
}

/** Revoke one key of the account; false when the account has no such key. */
export async function revokeApiKey(
  database: Database,
  accountId: string,
  apiKeyId: string
): Promise<boolean> {
  // Revoked by deleting: a deleted key is refused like one never made.
  const deleted = await database
    .delete(authApiKey)
    .where(
      and(eq(authApiKey.id, apiKeyId), eq(authApiKey.referenceId, accountId))
    )
    .returning({ id: authApiKey.id });
  return deleted.length > 0;
}
