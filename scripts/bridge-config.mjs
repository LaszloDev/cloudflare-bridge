// Shared by the scripts in this folder: the app's names
// (worker/bridge.config.mts) and what is built from them.
//
// The config file is TypeScript without anything Node cannot strip, so Node
// 22.18+ imports it as it is.

import path from "node:path";
import { pathToFileURL } from "node:url";

/** The app's repository: the bridge folder sits at its root. */
export const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../..");

export const { bridgeConfig } = await import(
  pathToFileURL(path.join(REPOSITORY_ROOT, "worker/bridge.config.mts")).href
);

/** Header that carries a request's signature (cloudflare-bridge/worker/lib/signature.ts). */
export const SIGNATURE_HEADER = `x-${bridgeConfig.slug}-signature`;

/** Hostname of a Preview of the Worker. */
export const previewHostnameOf = (previewName) =>
  `${previewName}-${bridgeConfig.workerName}.${bridgeConfig.workersSubdomain}.workers.dev`;

/** Whether the hostname is one of the Worker's Previews. */
export const isPreviewHostname = (hostname) =>
  /^[a-z0-9-]+$/.test(hostname.split(".")[0] ?? "") &&
  hostname.endsWith(
    `-${bridgeConfig.workerName}.${bridgeConfig.workersSubdomain}.workers.dev`
  ) &&
  hostname.split(".").length === 4;
