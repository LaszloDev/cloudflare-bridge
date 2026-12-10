// `emails.sendMail(...)` of the previous platform, sent with Cloudflare Email
// Sending (the `EMAIL` binding, wrangler.jsonc). The message has the shape
// action and lib code already passes (Nodemailer's): `to`, `subject`, `html`,
// `text`, `replyTo`, `attachments`.
//
// The sender is `EMAIL_FROM` unless the message names one. Its domain must be
// onboarded for Email Sending in the Cloudflare account; without that, and
// without the binding, sending fails with a message that says so.

import type { Database } from "../../db/client";
import { isProductionDeployment } from "../environment";
import { reportError } from "../sentry";
import { workerLogger } from "../../runtime/logger";
import {
  databaseRecipientDirectory,
  guardRecipients,
  type RecipientDirectory,
} from "./previewRecipientGuard";

type Address = string | { name?: string; address: string };

export type MailAttachment = {
  filename: string;
  /** Bytes, or text. `encoding: "base64"` marks text that is base64. */
  content: string | ArrayBuffer | ArrayBufferView;
  contentType?: string;
  encoding?: string;
  /** Content id of an inline image (`<img src="cid:…">`). */
  cid?: string;
};

export type MailMessage = {
  to: Address | Address[];
  cc?: Address | Address[];
  bcc?: Address | Address[];
  from?: Address;
  replyTo?: Address;
  subject: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: MailAttachment[];
};

export type BindingAddress = string | { email: string; name: string };

/** The structured message `env.EMAIL.send` takes. */
export type BindingMessage = {
  to: BindingAddress | BindingAddress[];
  cc?: BindingAddress | BindingAddress[];
  bcc?: BindingAddress | BindingAddress[];
  from: BindingAddress;
  replyTo?: BindingAddress;
  subject: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: BindingAttachment[];
};

/** An inline attachment names the content id the html refers to. */
type BindingAttachment = {
  content: string | ArrayBuffer | ArrayBufferView;
  filename: string;
  type: string;
} & (
  | { disposition: "inline"; contentId: string }
  | { disposition: "attachment"; contentId?: undefined }
);

export type EmailBinding = {
  send(message: BindingMessage): Promise<{ messageId: string }>;
};

export type Emails = {
  sendMail(message: MailMessage): Promise<{ messageId: string }>;
  /** The previous platform's custom SMTP transport; there is none here. */
  setTransport(): never;
};

export class EmailNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailNotConfiguredError";
  }
}

const NAMED_ADDRESS = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/;

/** `Name <a@b.c>`, `a@b.c` or `{ name, address }` as the binding wants it. */
const bindingAddressOf = (address: Address): BindingAddress => {
  if (typeof address !== "string") {
    return address.name
      ? { email: address.address, name: address.name }
      : address.address;
  }
  const named = address.match(NAMED_ADDRESS);
  if (!named) return address.trim();
  return named[1] ? { email: named[2]!.trim(), name: named[1] } : named[2]!.trim();
};

/**
 * Splits `a@x.com, "Buyer, Ada" <ada@y.com>; b@z.com` into its addresses: at
 * commas and semicolons that are not inside quotes or angle brackets.
 */
const splitAddressList = (list: string): string[] => {
  const addresses: string[] = [];
  let current = "";
  let quoted = false;
  let bracketed = false;
  for (const character of list) {
    if (character === '"') quoted = !quoted;
    else if (character === "<" && !quoted) bracketed = true;
    else if (character === ">" && !quoted) bracketed = false;
    if ((character === "," || character === ";") && !quoted && !bracketed) {
      addresses.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  addresses.push(current);
  return addresses.filter((address) => address.trim() !== "");
};

/** One address, a list, or a string that lists several addresses. */
const bindingAddressesOf = (
  addresses: Address | Address[]
): BindingAddress | BindingAddress[] => {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).flatMap(
    (address): Address[] =>
      typeof address === "string" ? splitAddressList(address) : [address]
  );
  const converted = list.map(bindingAddressOf);
  return converted.length === 1 ? converted[0]! : converted;
};

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  csv: "text/csv",
  txt: "text/plain",
  html: "text/html",
  json: "application/json",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
};

const contentTypeOf = (attachment: MailAttachment): string =>
  attachment.contentType ??
  CONTENT_TYPES[attachment.filename.split(".").pop()?.toLowerCase() ?? ""] ??
  "application/octet-stream";

/** Text content travels as base64, which is what the binding reads a string as. */
const bindingContentOf = (
  attachment: MailAttachment
): string | ArrayBuffer | ArrayBufferView => {
  if (attachment.content === undefined || attachment.content === null) {
    throw new Error(
      `Attachment "${attachment.filename}" has no content: only bytes or text can be attached, not a path or a stream`
    );
  }
  if (typeof attachment.content !== "string") return attachment.content;
  if (attachment.encoding === "base64") return attachment.content;
  if (attachment.encoding && !/^utf-?8$/i.test(attachment.encoding)) {
    throw new Error(
      `Attachment "${attachment.filename}": encoding "${attachment.encoding}" is not supported`
    );
  }
  const bytes = new TextEncoder().encode(attachment.content);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const bindingMessageOf = (
  message: MailMessage,
  defaultFrom: string | undefined
): BindingMessage => {
  const from = message.from ?? defaultFrom;
  if (!from) {
    throw new EmailNotConfiguredError(
      "No sender address: set EMAIL_FROM for this deployment"
    );
  }
  if (!message.html && !message.text) {
    throw new Error("An email needs html or text");
  }
  return {
    to: bindingAddressesOf(message.to),
    ...(message.cc ? { cc: bindingAddressesOf(message.cc) } : {}),
    ...(message.bcc ? { bcc: bindingAddressesOf(message.bcc) } : {}),
    from: bindingAddressOf(from),
    ...(message.replyTo ? { replyTo: bindingAddressOf(message.replyTo) } : {}),
    subject: message.subject,
    ...(message.html ? { html: message.html } : {}),
    ...(message.text ? { text: message.text } : {}),
    ...(message.headers ? { headers: message.headers } : {}),
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map(
            (attachment): BindingAttachment => ({
              content: bindingContentOf(attachment),
              filename: attachment.filename,
              type: contentTypeOf(attachment),
              ...(attachment.cid
                ? { disposition: "inline", contentId: attachment.cid }
                : { disposition: "attachment" }),
            })
          ),
        }
      : {}),
  };
};

/** The domain of an address, for log lines: never the address itself. */
const domainOf = (address: BindingAddress): string =>
  (typeof address === "string" ? address : address.email).split("@")[1] ?? "";

/** The id a `sendMail` answers with when the recipient guard sent nothing. */
export const WITHHELD_MESSAGE_ID = "not-sent:recipient-guard";

export const createEmails = (settings: {
  binding: EmailBinding | undefined;
  defaultFrom: string | undefined;
  /**
   * Set on every deployment that is not production: who may get email
   * there (previewRecipientGuard.ts). Production has none.
   */
  recipientDirectory?: RecipientDirectory;
}): Emails => ({
  async sendMail(message) {
    if (!settings.binding) {
      throw new EmailNotConfiguredError(
        "Email sending is not configured for this deployment (no EMAIL binding)"
      );
    }
    let bindingMessage = bindingMessageOf(message, settings.defaultFrom);
    if (settings.recipientDirectory) {
      const guarded = await guardRecipients(
        bindingMessage,
        settings.recipientDirectory
      );
      const withheldCount =
        guarded.withheld.to.length +
        guarded.withheld.cc.length +
        guarded.withheld.bcc.length;
      if (withheldCount > 0) {
        // Not production: the addresses are named, so a tester can see where
        // the email would have gone.
        workerLogger.warn(
          {
            event: "email_recipient_guard",
            outcome: guarded.message
              ? guarded.redirectedTo
                ? "redirected"
                : "recipients_dropped"
              : "blocked",
            reason: guarded.redirectedTo
              ? "Not production: recipients that are not staff were replaced by the signed-in tester"
              : "Not production: recipients that are not staff get no email, and no tester is signed in",
            withheldTo: guarded.withheld.to,
            withheldCc: guarded.withheld.cc,
            withheldBcc: guarded.withheld.bcc,
            redirectedTo: guarded.redirectedTo,
            subject: bindingMessage.subject,
          },
          guarded.message
            ? "Email recipients changed by the recipient guard"
            : "Email not sent: blocked by the recipient guard"
        );
      }
      // Not an error for the caller: it goes on as after a sent email.
      if (!guarded.message) return { messageId: WITHHELD_MESSAGE_ID };
      bindingMessage = guarded.message;
    }
    const recipients = [bindingMessage.to].flat();
    try {
      const result = await settings.binding.send(bindingMessage);
      workerLogger.info(
        {
          event: "email",
          messageId: result.messageId,
          recipientCount: recipients.length,
          recipientDomains: [...new Set(recipients.map(domainOf))],
          attachmentCount: bindingMessage.attachments?.length ?? 0,
        },
        "Email sent"
      );
      return result;
    } catch (error) {
      // The service's message can name the recipient; report only its code.
      const code = (error as { code?: unknown }).code;
      const errorCode = typeof code === "string" ? code : "unknown";
      reportError(new Error(`Email was not sent (${errorCode})`), {
        source: "email",
        tags: { emailErrorCode: errorCode },
      });
      throw error;
    }
  },
  setTransport() {
    throw new Error(
      "A custom mail transport is not available: email is sent with Cloudflare Email Sending"
    );
  },
});

export const emailsOf = (
  env: Env,
  requester: {
    database: Database;
    /** Shopify staff member id of the request, when it has one. */
    userId: string | undefined;
  }
): Emails =>
  createEmails({
    binding: env.EMAIL && {
      send: (message) => env.EMAIL.send(message),
    },
    defaultFrom: env.EMAIL_FROM || undefined,
    ...(isProductionDeployment(env)
      ? {}
      : { recipientDirectory: databaseRecipientDirectory(requester) }),
  });
