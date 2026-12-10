// Sign-in of one staff member through Shopify (OAuth authorization code
// grant with `grant_options[]=per-user`), used when the admin app is opened
// outside the Shopify admin. Shopify shows its own login, then answers with
// who signed in. The access token of that answer is not kept: the app calls
// the Admin API with the shop's offline token (credentials.ts), and needs the
// sign-in only to know the shop and the person.

import { shopifyFor, type ShopifyAppConfig } from "./shopifyApi";

export type SignedInStaffMember = {
  /** Shopify staff member id, as in an App Bridge token's `sub`. */
  userId: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  /** Seconds Shopify grants this sign-in. */
  expiresInSeconds: number;
};

export class StaffSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaffSignInError";
  }
}

/** Where the browser is sent to sign in at Shopify. */
export function staffSignInUrl(options: {
  shopDomain: string;
  apiKey: string;
  redirectUrl: string;
  state: string;
}): string {
  const url = new URL(`https://${options.shopDomain}/admin/oauth/authorize`);
  url.searchParams.set("client_id", options.apiKey);
  // No `scope`: the app's scopes are set by its configuration (managed
  // installation); a sign-in asks for none of its own.
  url.searchParams.set("redirect_uri", options.redirectUrl);
  url.searchParams.set("state", options.state);
  url.searchParams.set("grant_options[]", "per-user");
  return url.toString();
}

/** True when Shopify signed the query string of its redirect back. */
export async function isSignedByShopify(
  searchParams: URLSearchParams,
  config: ShopifyAppConfig
): Promise<boolean> {
  try {
    return await shopifyFor(config).utils.validateHmac(searchParams, {
      signator: "admin",
    });
  } catch {
    return false;
  }
}

type AccessTokenAnswer = {
  expires_in?: unknown;
  associated_user?: {
    id?: unknown;
    email?: unknown;
    email_verified?: unknown;
    first_name?: unknown;
    last_name?: unknown;
  };
};

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/**
 * Trade the code of Shopify's redirect for the staff member who signed in.
 * The token in Shopify's answer is dropped here and never leaves this
 * function.
 */
export async function staffMemberForCode(
  config: ShopifyAppConfig,
  shopDomain: string,
  code: string
): Promise<SignedInStaffMember> {
  let response: Response;
  try {
    response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_id: config.apiKey,
        client_secret: config.apiSecret,
        code,
      }),
    });
  } catch {
    throw new StaffSignInError("Shopify could not be reached");
  }
  if (!response.ok) {
    throw new StaffSignInError(
      `Shopify refused the sign-in code (HTTP ${response.status})`
    );
  }
  const answer = (await response.json().catch(() => ({}))) as AccessTokenAnswer;
  const staffMember = answer.associated_user;
  const userId =
    typeof staffMember?.id === "number" || typeof staffMember?.id === "string"
      ? String(staffMember.id)
      : null;
  if (!staffMember || !userId) {
    throw new StaffSignInError("Shopify's answer names no staff member");
  }
  return {
    userId,
    // An address Shopify says is not verified is not taken: the account
    // made from it could be someone else's, or an admin's by the admin list.
    email:
      staffMember.email_verified === false
        ? null
        : textOrNull(staffMember.email),
    firstName: textOrNull(staffMember.first_name),
    lastName: textOrNull(staffMember.last_name),
    expiresInSeconds:
      typeof answer.expires_in === "number" && answer.expires_in > 0
        ? answer.expires_in
        : 0,
  };
}
