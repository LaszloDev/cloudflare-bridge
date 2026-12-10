// Stand-in for `@shopify/app-bridge-react`. Inside the Shopify admin it is
// the real package. Opened outside the admin (cloudflare-bridge/web/standalone.ts)
// there is no App Bridge, and the parts the app uses get a plain-browser
// equivalent:
//   - `useAppBridge()`: `config.shop`, `idToken()`, `saveBar.show/hide`,
//     `toast.show`
//   - `<ui-save-bar>`: a bar fixed to the top of the page
//   - `<NavMenu>`: nothing; the app's own top bar carries the same links
//
// Anything else of App Bridge (resource pickers, modals, intents) exists
// only inside the Shopify admin.

import type { ReactNode } from "react";

// By path: the package's own name is aliased to this file.
import * as appBridgeReact from "../../node_modules/@shopify/app-bridge-react/dist/index.js";
import { isStandalone, standaloneSession } from "./standalone";

export * from "../../node_modules/@shopify/app-bridge-react/dist/index.js";

const SAVE_BAR_ELEMENT = "ui-save-bar";
const TOAST_MILLISECONDS = 5000;

/**
 * `<ui-save-bar>` outside the Shopify admin: hidden until shown, then a bar
 * at the top of the page holding the buttons the page put into it. The
 * buttons keep their own click handlers; `variant="primary"`, `loading` and
 * `disabled` are styled as the admin's bar shows them.
 */
class StandaloneSaveBar extends HTMLElement {
  connectedCallback() {
    this.hidden = true;
    Object.assign(this.style, {
      position: "fixed",
      top: "0",
      left: "0",
      right: "0",
      zIndex: "600",
      display: "none",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: "8px",
      padding: "10px 16px",
      background: "#1a1a1a",
      color: "#ffffff",
      fontFamily: "Inter, system-ui, sans-serif",
      fontSize: "13px",
    });
  }

  show() {
    this.hidden = false;
    this.style.display = "flex";
    for (const button of this.querySelectorAll("button")) {
      const primary = button.getAttribute("variant") === "primary";
      Object.assign(button.style, {
        order: primary ? "2" : "1",
        padding: "6px 12px",
        borderRadius: "8px",
        border: "none",
        cursor: "pointer",
        font: "inherit",
        fontWeight: "600",
        background: primary ? "#ffffff" : "#404040",
        color: primary ? "#1a1a1a" : "#ffffff",
      });
    }
  }

  hide() {
    this.hidden = true;
    this.style.display = "none";
  }
}

const saveBarOf = (id: string): StandaloneSaveBar | null => {
  const element = document.getElementById(id);
  return element instanceof StandaloneSaveBar ? element : null;
};

const showToast = (message: string, options?: { isError?: boolean }) => {
  const toast = document.createElement("div");
  toast.setAttribute("role", "status");
  toast.textContent = message;
  Object.assign(toast.style, {
    position: "fixed",
    bottom: "24px",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: "700",
    padding: "10px 16px",
    borderRadius: "8px",
    background: options?.isError ? "#8e1f0b" : "#1a1a1a",
    color: "#ffffff",
    fontFamily: "Inter, system-ui, sans-serif",
    fontSize: "13px",
    boxShadow: "0 4px 12px rgba(0, 0, 0, 0.25)",
  });
  document.body.appendChild(toast);
  window.setTimeout(() => toast.remove(), TOAST_MILLISECONDS);
  return String(Date.now());
};

const toBase64Url = (text: string): string =>
  btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * What `useAppBridge()` returns outside the Shopify admin. `idToken()` is
 * not a credential here (the session cookie is): it only tells the page who
 * is signed in, in the shape the page already reads (`sub`).
 */
const standaloneAppBridge = {
  get config() {
    return {
      shop: standaloneSession()?.shopDomain ?? "",
      apiKey:
        (
          window as unknown as {
            gadgetConfig?: { apiKeys?: { shopify?: string } };
          }
        ).gadgetConfig?.apiKeys?.shopify ?? "",
      locale: navigator.language,
    };
  },
  idToken: async (): Promise<string> => {
    const claims = { sub: standaloneSession()?.userId ?? "" };
    return `standalone.${toBase64Url(JSON.stringify(claims))}.unsigned`;
  },
  saveBar: {
    show: async (id: string) => saveBarOf(id)?.show(),
    hide: async (id: string) => saveBarOf(id)?.hide(),
    toggle: async (id: string) => {
      const saveBar = saveBarOf(id);
      if (!saveBar) return;
      if (saveBar.hidden) saveBar.show();
      else saveBar.hide();
    },
    leaveConfirmation: async () => undefined,
  },
  toast: {
    show: showToast,
    hide: () => undefined,
  },
  loading: () => undefined,
};

if (isStandalone() && !customElements.get(SAVE_BAR_ELEMENT)) {
  customElements.define(SAVE_BAR_ELEMENT, StandaloneSaveBar);
}

export const useAppBridge = (): ReturnType<
  typeof appBridgeReact.useAppBridge
> =>
  // The same branch for the life of the page, so the order of hooks holds.
  isStandalone()
    ? (standaloneAppBridge as unknown as ReturnType<
        typeof appBridgeReact.useAppBridge
      >)
    : appBridgeReact.useAppBridge();

export function NavMenu(props: { children?: ReactNode }) {
  if (isStandalone()) return null;
  return <appBridgeReact.NavMenu>{props.children}</appBridgeReact.NavMenu>;
}
