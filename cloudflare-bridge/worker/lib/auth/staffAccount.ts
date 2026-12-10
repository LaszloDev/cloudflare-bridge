// The account of a Shopify staff member, made the first time Shopify
// identifies the person in this environment (accounts.ts): when they open
// the app in the Shopify admin (the session token names them by id only) or
// sign in through Shopify outside it (Shopify's answer carries their name
// and address).
//
// The address and name come from what is known here, in this order: what
// the caller already has, the person's `app_shopify_user` row (filled by a
// sign-in or by the nightly staff list), and, for a person seen for the
// first time, one read of the staff member from Shopify's Admin API. A
// person Shopify gives no address for still gets an account, with a
// placeholder address, and takes the real one over once it is known.

import { settings } from "bridge-app/settings";

import { openDatabase } from "../../db/client";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../runtime/runtime";
import { runInScope } from "../../runtime/scope";
import {
  ensureStaffAccount,
  findAccountOfStaffMember,
  type Account,
} from "./accounts";
import { isApiKeyAuthOn } from "./createAuth";

export type KnownStaffMember = {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
};

/** Reads one staff member from Shopify; null when Shopify does not say. */
export type StaffMemberLookup = (
  shopId: string,
  shopifyUserId: string
) => Promise<KnownStaffMember | null>;

const STAFF_MEMBER_QUERY = `#graphql
  query StaffMemberForAccount($id: ID!) {
    staffMember(id: $id) {
      email
      firstName
      lastName
    }
  }
`;

/**
 * How long an app open waits for Shopify's answer about a new person.
 * Shopify's client retries a failed call for longer than a page load should
 * wait; past this the account is made without an address.
 */
export const STAFF_LOOKUP_TIMEOUT_MILLISECONDS = 2500;

const withinTimeLimit = <Value>(
  work: Promise<Value>
): Promise<Value | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeLimit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), STAFF_LOOKUP_TIMEOUT_MILLISECONDS);
  });
  // A late failure of the slower side must not surface as unhandled.
  work.catch(() => undefined);
  return Promise.race([work, timeLimit]).finally(() => clearTimeout(timer));
};

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

/**
 * The staff member as Shopify's Admin API has them (scope `read_users`),
 * written to their staff record as well.
 */
const lookUpAtShopify =
  (env: Env, request: Request): StaffMemberLookup =>
  async (shopId, shopifyUserId) => {
    const runtime = createRuntime(env, { registry: actionRegistry });
    const scope = createScope(runtime, { shopId, request });
    return runInScope(scope, async () => {
      const client = scope.connections.shopify.current;
      if (!client) return null;
      const data = await client.graphql<{
        staffMember?: {
          email?: unknown;
          firstName?: unknown;
          lastName?: unknown;
        } | null;
      }>(STAFF_MEMBER_QUERY, {
        id: `gid://shopify/StaffMember/${shopifyUserId}`,
      });
      if (!data.staffMember) return null;
      const staffMember: KnownStaffMember = {
        email: textOrNull(data.staffMember.email),
        firstName: textOrNull(data.staffMember.firstName),
        lastName: textOrNull(data.staffMember.lastName),
      };
      await settings.staff.remember(scope.api, shopId, shopifyUserId, {
        email: staffMember.email || undefined,
        firstName: staffMember.firstName || undefined,
        lastName: staffMember.lastName || undefined,
      });
      return staffMember;
    });
  };

const nameOf = (staffMember: KnownStaffMember): string | null =>
  [staffMember.firstName, staffMember.lastName]
    .filter((part): part is string => Boolean(part))
    .join(" ") || null;

/**
 * Make sure the staff member has an account, and that it carries what is
 * known about them. Null where the account store is off.
 *
 * Shopify is asked only for a person who has no account yet and no stored
 * address, so a later app open costs two small reads and no Shopify call.
 */
export async function provisionStaffAccount(
  env: Env,
  request: Request,
  staffMember: {
    shopId: string;
    shopifyUserId: string;
  } & Partial<KnownStaffMember>,
  lookUpStaffMember: StaffMemberLookup = lookUpAtShopify(env, request)
): Promise<Account | null> {
  if (!isApiKeyAuthOn(env)) return null;
  const { shopId, shopifyUserId } = staffMember;
  const database = openDatabase(env);

  let known: KnownStaffMember = {
    email: staffMember.email ?? null,
    firstName: staffMember.firstName ?? null,
    lastName: staffMember.lastName ?? null,
  };
  if (!known.email) {
    const stored = await settings.staff.find(database, shopId, shopifyUserId);
    if (stored) {
      known = {
        email: stored.email,
        firstName: known.firstName ?? stored.firstName,
        lastName: known.lastName ?? stored.lastName,
      };
    }
  }
  if (
    !known.email &&
    !(await findAccountOfStaffMember(database, shopId, shopifyUserId))
  ) {
    try {
      const atShopify = await withinTimeLimit(
        lookUpStaffMember(shopId, shopifyUserId)
      );
      if (atShopify) {
        known = {
          email: atShopify.email,
          firstName: atShopify.firstName ?? known.firstName,
          lastName: atShopify.lastName ?? known.lastName,
        };
      }
    } catch {
      // Shopify may refuse (a plan without staff access, a person it does
      // not list) or take too long; the account is made without an address.
    }
  }

  return ensureStaffAccount(env, {
    shopId,
    shopifyUserId,
    email: known.email,
    name: nameOf(known),
  });
}
