// Stands in for the "gadget-server" module the action and lib files import.
// A path alias points that module name here (wrangler.jsonc `alias`,
// vitest.config.mts `resolve.alias`), so those files run unchanged.

import type { ActionContext } from "./actions";
import { currentScope } from "./scope";

export {
  applyParams,
  deleteRecord,
  preventCrossShopDataAccess,
  save,
} from "./shim";

// Type names that .js action files import by value (see the generator).
export * from "bridge-app/generated/gadget-server-placeholders.generated";

const forwardTo = (pick: () => object): object =>
  new Proxy(
    {},
    {
      get: (_target, property) => Reflect.get(pick(), property),
      has: (_target, property) => Reflect.has(pick(), property),
    }
  );

/** `import { api } from "gadget-server"`: the current request's api. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const api: any = forwardTo(() => currentScope().api);

/** `import { logger } from "gadget-server"`: the current request's logger. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const logger: any = forwardTo(() => currentScope().logger);

/** `import { connections } from "gadget-server"`: the current request's. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const connections: any = forwardTo(
  () => currentScope().connections
);

/**
 * `assert(value, message)`: returns the value, or throws when it is missing
 * or false.
 */
export function assert<Value>(
  value: Value,
  message = "assertion failed"
): NonNullable<Value> {
  if (value === null || value === undefined || value === false) {
    throw new Error(message);
  }
  return value as NonNullable<Value>;
}

/**
 * `import { emails } from "gadget-server"`: sends with Cloudflare Email
 * Sending (cloudflare-bridge/worker/lib/email/sendMail.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const emails: any = forwardTo(() => currentScope().emails);

export type ActionOptions = {
  actionType?: "create" | "update" | "delete" | "custom";
  [option: string]: unknown;
};
export type AmbientContext = ActionContext;
export type RouteContext = ActionContext;
export type ActionRun = (context: ActionContext) => Promise<unknown>;
export type ActionOnSuccess = (context: ActionContext) => Promise<unknown>;
export type GadgetModel = Record<string, unknown>;
export type GadgetSettings = Record<string, unknown>;
export type GadgetPermissions = Record<string, unknown>;
