// Stands in for "@sentry/node", which action and lib code imports to report
// a handled error (api/lib/sentry/captureServerException.ts). Reports go
// through the Worker's own Sentry client, tagged with the running trace.

import { reportError } from "../lib/sentry";

/** The Worker's client is set up at the entry (cloudflare-bridge/worker/entry.ts). */
export const init = (): void => undefined;

export const captureException = (
  error: unknown,
  hint?: { extra?: Record<string, unknown> }
): void => {
  reportError(error, { source: "action", extra: hint?.extra });
};
