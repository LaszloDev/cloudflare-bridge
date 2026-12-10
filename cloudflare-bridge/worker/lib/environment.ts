// Which environment is this deployment? Production and local dev process
// their own jobs; a Preview is addressed by its name.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

const PREVIEW_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * True only in a Preview and in local dev. Any other value of ENVIRONMENT, a
 * missing one included, counts as production.
 */
export const isNonProductionEnvironment = (env: Env): boolean =>
  env.ENVIRONMENT === "preview" || env.ENVIRONMENT === "local";

/** Environment names that never belong to a Preview. */
const RESERVED_NAMES = new Set(["production", "local", "preview"]);

/**
 * True for a name that is safe to place into a Preview hostname and cannot be
 * mistaken for another environment.
 */
export const isValidPreviewName = (name: string): boolean =>
  PREVIEW_NAME_PATTERN.test(name) && !RESERVED_NAMES.has(name);

/**
 * True only for the production deployment (the Worker's top level). A
 * Preview, local dev and an environment with any other name are not.
 */
export const isProductionDeployment = (env: Pick<Env, "ENVIRONMENT">): boolean =>
  env.ENVIRONMENT === "production";

/**
 * The name jobs are tagged with: "production", "local", or the Preview name.
 *
 * A Preview learns its name from the `PREVIEW_NAME` var set at deploy time,
 * else from its own hostname (`<name>-<worker>.<subdomain>.workers.dev`).
 */
export function resolveEnvironmentName(env: Env, requestUrl?: string): string {
  if (env.ENVIRONMENT !== "preview") return env.ENVIRONMENT;

  if (env.PREVIEW_NAME && isValidPreviewName(env.PREVIEW_NAME)) {
    return env.PREVIEW_NAME;
  }

  if (requestUrl) {
    const hostLabel = new URL(requestUrl).hostname.split(".")[0];
    const workerSuffix = `-${bridgeConfig.workerName}`;
    if (hostLabel.endsWith(workerSuffix)) {
      const previewName = hostLabel.slice(0, -workerSuffix.length);
      if (isValidPreviewName(previewName)) return previewName;
    }
  }

  throw new Error(
    "Cannot resolve the Preview name: set the PREVIEW_NAME var at deploy time"
  );
}
