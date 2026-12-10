// The recipient guard of every deployment that is not production. A Preview
// and local dev work on test stores whose orders can carry the addresses of
// real people outside the team; no email the app sends may
// reach them. Emails Shopify sends itself (an order invoice, a `notifyCustomer`
// notification) do not pass here and are not guarded.
//
// A recipient that is a staff address (the email of a staff record of the app)
// gets its email unchanged. Every other recipient is replaced by the tester:
// the signed-in staff member of the request. Without one (cron, webhook,
// job) the email to that recipient is not sent. An email that lost a
// recipient says so in its subject: `[to: customer@example.com] <subject>`.

import { settings } from "bridge-app/settings";

import type { Database } from "../../db/client";
import type { BindingAddress, BindingMessage } from "./sendMail";

/** What the guard needs to know about staff and the signed-in person. */
export type RecipientDirectory = {
  /** Of the given addresses (trimmed, lower case), those of staff. */
  staffEmailsAmong(emails: string[]): Promise<Set<string>>;
  /** The email of the signed-in tester; null when there is none. */
  testerEmail(): Promise<string | null>;
};

export type GuardedMessage = {
  /** The message to send; null when no recipient is left. */
  message: BindingMessage | null;
  /** Addresses the email was meant for and does not go to. */
  withheld: { to: string[]; cc: string[]; bcc: string[] };
  /** The tester the withheld `to` addresses were replaced by, if any. */
  redirectedTo: string | null;
};

const emailOf = (address: BindingAddress): string =>
  typeof address === "string" ? address : address.email;

const normalizedEmailOf = (address: BindingAddress): string =>
  emailOf(address).trim().toLowerCase();

const listOf = (
  addresses: BindingAddress | BindingAddress[] | undefined
): BindingAddress[] =>
  addresses === undefined
    ? []
    : Array.isArray(addresses)
      ? addresses
      : [addresses];

/** One address stays one address, as `bindingMessageOf` writes it. */
const fieldOf = (
  addresses: BindingAddress[]
): BindingAddress | BindingAddress[] =>
  addresses.length === 1 ? addresses[0]! : addresses;

const subjectPrefixOf = (withheld: GuardedMessage["withheld"]): string => {
  const parts = (["to", "cc", "bcc"] as const)
    .filter((field) => withheld[field].length > 0)
    .map((field) => `${field}: ${withheld[field].join(", ")}`);
  return `[${parts.join("; ")}]`;
};

/**
 * Apply the rule to one message. A message whose recipients are all staff
 * comes back as the same object.
 */
export async function guardRecipients(
  message: BindingMessage,
  directory: RecipientDirectory
): Promise<GuardedMessage> {
  const recipients = {
    to: listOf(message.to),
    cc: listOf(message.cc),
    bcc: listOf(message.bcc),
  };
  const staffEmails = await directory.staffEmailsAmong([
    ...new Set(
      [...recipients.to, ...recipients.cc, ...recipients.bcc].map(
        normalizedEmailOf
      )
    ),
  ]);
  const isStaff = (address: BindingAddress): boolean =>
    staffEmails.has(normalizedEmailOf(address));
  const withheldOf = (addresses: BindingAddress[]): string[] =>
    addresses
      .filter((address) => !isStaff(address))
      .map((address) => emailOf(address).trim());

  const withheld = {
    to: withheldOf(recipients.to),
    cc: withheldOf(recipients.cc),
    bcc: withheldOf(recipients.bcc),
  };
  if (
    withheld.to.length === 0 &&
    withheld.cc.length === 0 &&
    withheld.bcc.length === 0
  ) {
    return { message, withheld, redirectedTo: null };
  }

  let to = recipients.to.filter(isStaff);
  let cc = recipients.cc.filter(isStaff);
  let bcc = recipients.bcc.filter(isStaff);

  // Only a withheld `to` address is replaced by the tester; a withheld cc
  // or bcc address is dropped.
  let redirectedTo: string | null = null;
  if (withheld.to.length > 0) {
    const testerEmail = (await directory.testerEmail())?.trim() || null;
    if (testerEmail) {
      redirectedTo = testerEmail;
      const alreadyAddressed = to.some(
        (address) => normalizedEmailOf(address) === testerEmail.toLowerCase()
      );
      if (!alreadyAddressed) to = [...to, testerEmail];
    }
  }

  // An email needs a `to`: staff in cc, else in bcc, take its place.
  if (to.length === 0 && cc.length > 0) {
    to = cc;
    cc = [];
  }
  if (to.length === 0 && bcc.length > 0) {
    to = bcc;
    bcc = [];
  }
  if (to.length === 0) return { message: null, withheld, redirectedTo };

  const { cc: _originalCc, bcc: _originalBcc, ...rest } = message;
  return {
    message: {
      ...rest,
      to: fieldOf(to),
      ...(cc.length > 0 ? { cc: fieldOf(cc) } : {}),
      ...(bcc.length > 0 ? { bcc: fieldOf(bcc) } : {}),
      subject: `${subjectPrefixOf(withheld)} ${message.subject}`,
    },
    withheld,
    redirectedTo,
  };
}

/**
 * Staff and tester as the app's staff directory knows them. An address
 * counts as staff when any staff record carries it, of whichever shop: a job
 * or a webhook has no shop in scope, and the records of a non-production
 * database are all staff of test stores.
 */
export const databaseRecipientDirectory = (requester: {
  database: Database;
  /** Shopify staff member id of the request: the id of its staff record. */
  userId: string | undefined;
}): RecipientDirectory => ({
  staffEmailsAmong: (emails) =>
    settings.staff.emailsAmong(requester.database, emails),
  testerEmail: async () =>
    requester.userId
      ? settings.staff.emailOf(requester.database, requester.userId)
      : null,
});
