// The app's staff list for the bridge
// (cloudflare-bridge/worker/runtime/bridgeSettings.ts): one record per
// person and shop, with the Shopify staff id as the record's id.
//
// Written here for a model `<staffModel>` with the fields `email`,
// `firstName`, `lastName` and a `shop` link. An app that has no such model
// adds one (a model file and its migration are enough: no Gadget model is
// needed), or adapts the six functions to the model it has.

import { and, eq, gt, inArray, sql } from "drizzle-orm";

import type {
  StaffDirectory,
  StaffMemberDetails,
} from "../cloudflare-bridge/worker/runtime/bridgeSettings";
import { <staffModel> as staff } from "./db/schema/models";

const storedFieldsOf = (details: StaffMemberDetails) => ({
  ...(details.email !== undefined ? { email: details.email } : {}),
  ...(details.firstName !== undefined ? { firstName: details.firstName } : {}),
  ...(details.lastName !== undefined ? { lastName: details.lastName } : {}),
});

const memberFields = {
  id: staff.id,
  email: staff.email,
  firstName: staff.firstName,
  lastName: staff.lastName,
};

const normalizedEmail = sql<string>`lower(trim(${staff.email}))`;

export const staffDirectory: StaffDirectory = {
  async remember(api, shopId, staffId, details) {
    // api.internal because the row id is set by the caller (the Shopify
    // staff id), not handed out.
    await api.internal.<staffModel>.upsert({
      id: staffId,
      ...storedFieldsOf(details),
      shop: { _link: shopId },
    });
  },

  async find(database, shopId, staffId) {
    const [stored] = await database
      .select(memberFields)
      .from(staff)
      .where(and(eq(staff.id, staffId), eq(staff.shopId, shopId)))
      .limit(1);
    return stored ?? null;
  },

  async exists(database, staffId) {
    const [taken] = await database
      .select({ id: staff.id })
      .from(staff)
      .where(eq(staff.id, staffId))
      .limit(1);
    return taken !== undefined;
  },

  // Records with a positive id are Shopify's staff members; the bridge gives
  // a negative id to a person it adds by hand and to the service user.
  shopifyStaffOfShop: (database, shopId) =>
    database
      .select(memberFields)
      .from(staff)
      .where(and(eq(staff.shopId, shopId), gt(staff.id, "0"))),

  async emailsAmong(database, emails) {
    if (emails.length === 0) return new Set();
    const staffRows = await database
      .select({ email: normalizedEmail })
      .from(staff)
      .where(inArray(normalizedEmail, emails));
    return new Set(staffRows.map((staffRow) => staffRow.email));
  },

  async emailOf(database, staffId) {
    const [stored] = await database
      .select({ email: staff.email })
      .from(staff)
      .where(eq(staff.id, staffId));
    return stored?.email?.trim() || null;
  },
};
