// The app opened outside the Shopify admin, in a browser tab of its own.
// The Worker marks such a page in `window.gadgetConfig.standalone` and serves
// it without App Bridge (cloudflare-bridge/worker/http/adminPage.ts). A staff member signs in
// through Shopify and the browser then holds a session cookie
// (cloudflare-bridge/worker/http/standaloneAuth.ts); requests carry no session token. Where
// the deployment has accounts with a password (cloudflare-bridge/worker/lib/auth/), the page
// also takes an email and a password.

export type StandaloneSession = {
  shopDomain: string;
  userId: string | null;
};

type PageConfig = { standalone?: boolean; passwordSignIn?: boolean };

const pageConfig = (): PageConfig | undefined =>
  (window as unknown as { gadgetConfig?: PageConfig }).gadgetConfig;

/** True when the Worker served this page for use outside the Shopify admin. */
export const isStandalone = (): boolean => Boolean(pageConfig()?.standalone);

/** True when this deployment signs accounts in with email and password. */
export const hasPasswordSignIn = (): boolean =>
  Boolean(pageConfig()?.passwordSignIn);

let currentSession: StandaloneSession | undefined;

/** Set by the Provider once the session cookie was accepted. */
export const setStandaloneSession = (session: StandaloneSession): void => {
  currentSession = session;
};

export const standaloneSession = (): StandaloneSession | undefined =>
  currentSession;

/** Where the browser goes to sign a staff member of `shop` in. */
export const signInUrl = (shop: string): string =>
  `/api/auth/shopify/login?shop=${encodeURIComponent(shop.trim())}`;

const PASSWORD_SIGN_IN_PATH = "/api/better-auth/sign-in/email";
const PASSWORD_SIGN_OUT_PATH = "/api/better-auth/sign-out";

export type PasswordSignInResult =
  | { signedIn: true }
  | { signedIn: false; message: string };

/**
 * Signs an account in with its email and password. On success the browser
 * holds the account's session cookie.
 */
export async function signInWithPassword(
  email: string,
  password: string
): Promise<PasswordSignInResult> {
  const response = await fetch(PASSWORD_SIGN_IN_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: email.trim(), password }),
  });
  if (response.ok) return { signedIn: true };
  if (response.status === 429) {
    return {
      signedIn: false,
      message: "Too many attempts. Wait a minute and try again.",
    };
  }
  if (response.status === 401 || response.status === 400) {
    return { signedIn: false, message: "The email or password is not right." };
  }
  return {
    signedIn: false,
    message: `Sign-in failed with HTTP ${response.status}`,
  };
}

/** Forget the session cookies and show the sign-in page again. */
export async function signOut(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" });
  if (hasPasswordSignIn()) {
    await fetch(PASSWORD_SIGN_OUT_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => undefined);
  }
  window.location.assign("/");
}
