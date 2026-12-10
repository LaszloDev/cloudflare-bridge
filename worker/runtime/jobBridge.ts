// Runs a queued action: the job a call to `api.enqueue(api.someAction, params)`
// produced. Jobs have no signed-in shop; action code selects the shop itself
// with `connections.shopify.setCurrentShop(shopId)`, as it always did.

import { runGlobalAction, runModelAction, type Trigger } from "./actions";
import { RuntimeUsageError } from "./errors";
import type { RecordData } from "./record";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "./runtime";
import { runInScope } from "./scope";

const GLOBAL_PREFIX = "global:";
const MODEL_PREFIX = "model:";

const BACKGROUND_TRIGGER: Trigger = { type: "background_action" };

/** True for job action names produced by `api.enqueue`. */
export const isActionJob = (action: string): boolean =>
  action.startsWith(GLOBAL_PREFIX) || action.startsWith(MODEL_PREFIX);

export async function runActionJob(
  env: Env,
  action: string,
  params: RecordData
): Promise<unknown> {
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime);

  return runInScope(scope, async () => {
    if (action.startsWith(GLOBAL_PREFIX)) {
      return runGlobalAction(
        scope,
        action.slice(GLOBAL_PREFIX.length),
        params,
        BACKGROUND_TRIGGER
      );
    }

    const [modelName, actionName] = action
      .slice(MODEL_PREFIX.length)
      .split(".");
    if (!modelName || !actionName) {
      throw new RuntimeUsageError(`Malformed job action "${action}"`);
    }
    const { id, ...input } = params;
    const record = await runModelAction(scope, modelName, actionName, {
      id,
      input,
      trigger: BACKGROUND_TRIGGER,
    });
    return { id: record.id };
  });
}
