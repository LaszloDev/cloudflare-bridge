// Stand-in for `@gadgetinc/react-shopify-app-bridge`: the Provider that
// signs the embedded app in, and `useGadget()`.
//
// App Bridge itself is loaded by index.html from Shopify's CDN. On mount the
// Provider sends the session token to POST /api/shopify/session, which on a
// shop's first visit exchanges it for an offline token and creates the shop
// row (cloudflare-bridge/worker/app.ts). Until that answers, `loading` is true.
//
// Opened outside the Shopify admin (cloudflare-bridge/web/standalone.ts) there is no
// session token: the same call is answered from the session cookie, and
// without one the Provider shows the sign-in page: Shopify's sign-in and,
// where the deployment has accounts with a password, an email and password
// form.

import { bridgeConfig } from "bridge-app/bridge.config.mts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import * as Sentry from "@sentry/react";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  Divider,
  Form,
  FormLayout,
  Page,
  Text,
  TextField,
} from "@shopify/polaris";

import {
  hasPasswordSignIn,
  isStandalone,
  setStandaloneSession,
  signInUrl,
  signInWithPassword,
} from "./standalone";
import { sessionToken } from "./transport";

export enum AppType {
  Embedded = "Embedded",
  Standalone = "Standalone",
}

export type ShopSession = {
  shopId: string;
  shopDomain: string;
  userId: string | null;
  environment: string;
};

export type GadgetAuthState = {
  loading: boolean;
  isAuthenticated: boolean;
  isEmbedded: boolean;
  canAuth: boolean;
  error: Error | undefined;
  session: ShopSession | undefined;
};

const initialState: GadgetAuthState = {
  loading: true,
  isAuthenticated: false,
  isEmbedded: false,
  canAuth: false,
  error: undefined,
  session: undefined,
};

const GadgetAuthContext = createContext<GadgetAuthState>(initialState);

const isInsideIframe = (): boolean => {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
};

/** Thrown when the standalone page has no valid session cookie. */
class NotSignedInError extends Error {}

async function authorizeSession(standalone: boolean): Promise<ShopSession> {
  const response = await fetch("/api/shopify/session", {
    method: "POST",
    // Standalone: the browser adds the session cookie by itself.
    headers: standalone
      ? {}
      : { authorization: `Bearer ${await sessionToken()}` },
  });
  const body = await response.json().catch(() => ({}));
  if (standalone && response.status === 401) throw new NotSignedInError();
  if (!response.ok) {
    throw new Error(
      body.message ??
        body.error ??
        `Sign-in failed with HTTP ${response.status}`
    );
  }
  return body as ShopSession;
}

/** The shop last signed in to from this browser, to prefill the form. */
const LAST_SHOP_KEY = `${bridgeConfig.slug}.standalone.shop`;

const lastShop = (): string => {
  try {
    return window.localStorage.getItem(LAST_SHOP_KEY) ?? "";
  } catch {
    return "";
  }
};

const rememberShop = (shop: string): void => {
  try {
    window.localStorage.setItem(LAST_SHOP_KEY, shop);
  } catch {
    // Storage can be blocked; the form then starts empty.
  }
};

/**
 * The email and password form of the sign-in page. An account gets its
 * password from an admin of its shop; there is no sign-up.
 */
function PasswordSignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string>();

  const submit = useCallback(async () => {
    if (!email.trim() || !password || submitting) return;
    setSubmitting(true);
    setMessage(undefined);
    try {
      const result = await signInWithPassword(email, password);
      if (result.signedIn) {
        window.location.assign("/");
        return;
      }
      setMessage(result.message);
    } catch (error) {
      Sentry.captureException(error);
      setMessage("Sign-in failed. Check your connection and try again.");
    }
    setSubmitting(false);
  }, [email, password, submitting]);

  return (
    <Form onSubmit={submit}>
      <FormLayout>
        {message ? <Banner tone="critical">{message}</Banner> : null}
        <TextField
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
        />
        <TextField
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
        />
        <Button
          submit
          loading={submitting}
          disabled={!email.trim() || !password}
        >
          Sign in
        </Button>
      </FormLayout>
    </Form>
  );
}

/**
 * Shown outside the Shopify admin to someone who is not signed in. Signing
 * in happens at Shopify, with the person's own staff account, or with the
 * email and password of an account an admin made.
 */
function StandaloneSignIn() {
  const [shop, setShop] = useState(lastShop);
  const [passwordSignIn] = useState(hasPasswordSignIn);
  const submit = useCallback(() => {
    if (!shop.trim()) return;
    rememberShop(shop.trim());
    window.location.assign(signInUrl(shop));
  }, [shop]);

  return (
    <Page narrowWidth>
      <Card>
        <BlockStack gap="400">
          <Text as="h1" variant="headingMd">
            Sign in to {bridgeConfig.title}
          </Text>
          <Text as="p">
            Sign in with your Shopify staff account. Shopify asks for your login
            and sends you back here.
          </Text>
          <Form onSubmit={submit}>
            <FormLayout>
              <TextField
                label="Store"
                value={shop}
                onChange={setShop}
                autoComplete="off"
                placeholder="your-store.myshopify.com"
              />
              <Button submit variant="primary" disabled={!shop.trim()}>
                Sign in with Shopify
              </Button>
            </FormLayout>
          </Form>
          {passwordSignIn ? (
            <>
              <Divider />
              <Text as="p">Or sign in with your email and password.</Text>
              <PasswordSignIn />
            </>
          ) : null}
        </BlockStack>
      </Card>
    </Page>
  );
}

/**
 * Shown when the page was served for the Shopify admin but is not framed by
 * it (a browser that does not say where a page load goes).
 */
function OutsideShopifyAdmin() {
  return (
    <Page narrowWidth>
      <Card>
        <BlockStack gap="200">
          <Text as="h1" variant="headingMd">
            Open {bridgeConfig.title} from the Shopify admin
          </Text>
          <Text as="p">
            This app runs inside the Shopify admin. Open it from Apps in your
            store's admin.
          </Text>
        </BlockStack>
      </Card>
    </Page>
  );
}

export function Provider(props: {
  children: ReactNode;
  type?: AppType;
  shopifyApiKey?: string;
  api?: unknown;
}) {
  // Decided before the first render: outside the Shopify admin App Bridge
  // does not create the `shopify` global, and the app's components call
  // `useAppBridge()`, which throws without it.
  const [standalone] = useState(isStandalone);
  const [isEmbedded] = useState(
    () => !standalone && isInsideIframe() && Boolean(window.shopify)
  );
  const [state, setState] = useState<GadgetAuthState>(initialState);
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    if (!isEmbedded && !standalone) return;
    let cancelled = false;
    authorizeSession(standalone)
      .then((session) => {
        if (cancelled) return;
        if (standalone) {
          setStandaloneSession({
            shopDomain: session.shopDomain,
            userId: session.userId,
          });
        }
        setState({
          loading: false,
          isAuthenticated: true,
          isEmbedded,
          canAuth: true,
          error: undefined,
          session,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof NotSignedInError) {
          setSignedOut(true);
          return;
        }
        setState({
          ...initialState,
          loading: false,
          isEmbedded,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [isEmbedded, standalone]);

  if (standalone && signedOut) return <StandaloneSignIn />;
  if (!isEmbedded && !standalone) return <OutsideShopifyAdmin />;

  if (state.error) {
    return (
      <div style={{ padding: "24px", fontFamily: "system-ui, sans-serif" }}>
        <h1 style={{ fontSize: "18px" }}>The app could not sign in</h1>
        <p>{state.error.message}</p>
      </div>
    );
  }
  return (
    <GadgetAuthContext.Provider value={state}>
      {props.children}
    </GadgetAuthContext.Provider>
  );
}

export const useGadget = (): GadgetAuthState => useContext(GadgetAuthContext);
