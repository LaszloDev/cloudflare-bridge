// Serves the files under api/routes/ unchanged, at the paths the previous
// platform gave them (`api/routes/POST-checkout.ts` → `POST /checkout`). Each
// file exports a handler written for a Fastify-style `request` and `reply`;
// this module gives it those two objects and the same context an action gets.
//
// Who may call a route is decided here, not in the route file:
//
// - `appProxy`: only a request Shopify's App Proxy forwarded from a
//   storefront, proven by its signature (cloudflare-bridge/worker/lib/shopify/appProxy.ts).
//   The route then runs for the signature's shop: `connections.shopify`
//   talks to it and `currentAppProxy` names the logged-in customer.
// - `public`: anyone. These routes are called without the proxy (Shopify's
//   carrier service, links in emails, the admin app) and protect themselves
//   with a token in the URL or return nothing private.
//
// A route that is not listed is `appProxy`, so a new file is closed until
// someone decides otherwise. A request that carries a signature must carry a
// valid one, whatever the route.

import { settings } from "bridge-app/settings";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";

import {
  checkAppProxyRequest,
  type AppProxyRequest,
} from "../lib/shopify/appProxy";
import { findCredentialsByDomain } from "../lib/shopify/credentials";
import { shopifyAppConfigOf } from "../lib/shopify/shopifyApi";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../runtime/runtime";
import { runInScope } from "../runtime/scope";
import type { RouteAccess } from "../runtime/bridgeSettings";
import { logServerError } from "./errors";
import { routeRegistry } from "bridge-app/generated/routeRegistry.generated";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteHandler = (routeContext: any) => unknown;

export type RouteEntry = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Hono path, for example `/shipping/:shopId`. */
  path: string;
  load: () => Promise<{ default: RouteHandler }>;
};

export type { RouteAccess };

export const routeAccessOf = (entry: Pick<RouteEntry, "method" | "path">) =>
  settings.routeAccess[`${entry.method} ${entry.path}`] ?? "appProxy";

type RouteContext = Context<{ Bindings: Env }>;

/** The part of Fastify's reply the route files use. */
class Reply {
  statusCode = 200;
  sent = false;
  private readonly headerValues = new Headers();
  private payload: unknown;

  status(statusCode: number): this {
    this.statusCode = statusCode;
    return this;
  }

  code(statusCode: number): this {
    return this.status(statusCode);
  }

  header(name: string, value: unknown): this {
    this.headerValues.set(name, String(value));
    return this;
  }

  headers(values: Record<string, unknown>): this {
    for (const [name, value] of Object.entries(values)) this.header(name, value);
    return this;
  }

  type(contentType: string): this {
    return this.header("content-type", contentType);
  }

  send(payload?: unknown): this {
    this.payload = payload;
    this.sent = true;
    return this;
  }

  /** `redirect(302, url)` and `redirect(url, 302)` are both in use upstream. */
  redirect(first: number | string, second?: number | string): this {
    const [statusCode, location] =
      typeof first === "number" ? [first, second] : [second ?? 302, first];
    this.statusCode = Number(statusCode);
    this.header("location", String(location));
    return this.send();
  }

  toResponse(): Response {
    const { payload } = this;
    const bodiless = this.statusCode === 204 || this.statusCode === 304;
    if (payload === undefined || payload === null || bodiless) {
      return new Response(null, {
        status: this.statusCode,
        headers: this.headerValues,
      });
    }
    if (
      typeof payload === "string" ||
      payload instanceof ArrayBuffer ||
      ArrayBuffer.isView(payload) ||
      payload instanceof ReadableStream
    ) {
      if (!this.headerValues.has("content-type")) {
        this.headerValues.set(
          "content-type",
          typeof payload === "string"
            ? "text/plain; charset=utf-8"
            : "application/octet-stream"
        );
      }
      return new Response(payload as BodyInit, {
        status: this.statusCode,
        headers: this.headerValues,
      });
    }
    if (!this.headerValues.has("content-type")) {
      this.headerValues.set("content-type", "application/json; charset=utf-8");
    }
    return new Response(JSON.stringify(payload), {
      status: this.statusCode,
      headers: this.headerValues,
    });
  }
}

class UnreadableBodyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 = 400
  ) {
    super(message);
  }
}

/** The largest body a route reads, as on the previous platform (1 MiB). */
const BODY_LIMIT_BYTES = 1024 * 1024;

/** The body's text, read no further than the limit. */
const readLimitedText = async (request: Request): Promise<string> => {
  if (Number(request.headers.get("content-length") ?? 0) > BODY_LIMIT_BYTES) {
    throw new UnreadableBodyError("The request body is too large", 413);
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_LIMIT_BYTES) {
      await reader.cancel();
      throw new UnreadableBodyError("The request body is too large", 413);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
};

/** The body as Fastify would hand it over: parsed JSON or form fields. */
const readBody = async (request: Request): Promise<unknown> => {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const contentType = request.headers.get("content-type") ?? "";
  const text = await readLimitedText(request);
  if (contentType.includes("application/json")) {
    if (text === "") {
      throw new UnreadableBodyError("The JSON request body is empty");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new UnreadableBodyError("The request body is not valid JSON");
    }
  }
  if (text === "") return undefined;
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  return text;
};

/** The query as an object; a repeated parameter becomes an array. */
const queryObjectOf = (
  query: URLSearchParams
): Record<string, string | string[]> => {
  const values: Record<string, string | string[]> = {};
  for (const name of new Set(query.keys())) {
    const all = query.getAll(name);
    values[name] = all.length === 1 ? all[0]! : all;
  }
  return values;
};

const unauthorized = (context: RouteContext, reason: string) =>
  context.json({ error: "Unauthorized", reason }, 401);

/**
 * Checks the App Proxy signature and finds the shop it names. Answers with a
 * response when the request may not go on.
 */
const authorize = async (
  context: RouteContext,
  access: RouteAccess,
  runtime: ReturnType<typeof createRuntime>
): Promise<
  { proxy?: AppProxyRequest; proxyShopId?: string } | { response: Response }
> => {
  const appConfig = shopifyAppConfigOf(context.env);
  if (!appConfig) {
    return access === "public"
      ? {}
      : { response: context.json({ error: "NOT_CONFIGURED" }, 503) };
  }
  const check = await checkAppProxyRequest(
    appConfig.apiSecret,
    new URL(context.req.url).searchParams
  );
  if (check.status === "invalid") {
    return { response: unauthorized(context, `app proxy ${check.reason}`) };
  }
  if (check.status === "unsigned") {
    return access === "public"
      ? {}
      : { response: unauthorized(context, "app proxy signature required") };
  }
  const credentials = await findCredentialsByDomain(
    runtime.database,
    appConfig.apiKey,
    check.proxy.shopDomain
  );
  if (!credentials) {
    return { response: unauthorized(context, "shop not installed") };
  }
  return { proxy: check.proxy, proxyShopId: String(credentials.shopId) };
};

const serve = (entry: RouteEntry) => async (context: RouteContext) => {
  const runtime = createRuntime(context.env, { registry: actionRegistry });
  const authorized = await authorize(context, routeAccessOf(entry), runtime);
  if ("response" in authorized) return authorized.response;

  let body: unknown;
  try {
    body = await readBody(context.req.raw.clone());
  } catch (error) {
    if (error instanceof UnreadableBodyError) {
      return context.json({ error: error.message }, error.status);
    }
    throw error;
  }

  const scope = createScope(runtime, {
    request: context.req.raw,
    proxyShopId: authorized.proxyShopId,
    appProxy: authorized.proxy
      ? { loggedInCustomerId: authorized.proxy.loggedInCustomerId }
      : undefined,
  });
  const url = new URL(context.req.url);
  const request = {
    method: context.req.method,
    url: `${url.pathname}${url.search}`,
    query: queryObjectOf(url.searchParams),
    params: context.req.param(),
    headers: Object.fromEntries(context.req.raw.headers),
    body,
    raw: context.req.raw,
  };
  const reply = new Reply();

  try {
    const returned = await runInScope(scope, async () => {
      const handler = (await entry.load()).default;
      return handler({
        api: scope.api,
        logger: scope.logger,
        connections: scope.connections,
        session: scope.session,
        request,
        reply,
        params: request.params,
        currentAppUrl: scope.currentAppUrl,
        config: runtime.env,
        emails: scope.emails,
        trigger: { type: "route" },
        scope: {},
      });
    });
    // A handler may answer by returning a value instead of calling `send`.
    if (!reply.sent && returned !== undefined && returned !== reply) {
      reply.send(returned);
    }
    return reply.toResponse();
  } catch (error) {
    const reference = logServerError(
      `Route ${entry.method} ${entry.path} failed`,
      error
    );
    return context.json({ error: "INTERNAL_ERROR", reference }, 500);
  }
};

/** Hono path patterns of every route, for middleware that must cover them. */
export const routePaths = (
  entries: readonly RouteEntry[] = routeRegistry
): string[] => [...new Set(entries.map((entry) => entry.path))];

export const buildRoutes = (
  entries: readonly RouteEntry[] = routeRegistry
): Hono<{ Bindings: Env }> => {
  const routes = new Hono<{ Bindings: Env }>();
  // api/routes/+scope.ts allows every origin on every route.
  for (const path of routePaths(entries)) {
    routes.use(path, cors({ origin: (origin) => origin }));
  }
  for (const entry of entries) {
    routes.on(entry.method, entry.path, serve(entry));
  }
  return routes;
};
