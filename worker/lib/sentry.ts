// Error reporting to Sentry, the same project the admin app and the previous
// platform's backend report to. Without a DSN (`PUBLIC_SENTRY_DSN`) nothing
// is sent.
//
// What is reported: an error no handler caught (the entry in cloudflare-bridge/worker/entry.ts
// is wrapped), a job that failed, a request the Worker answered with a
// server error, a sync that ended in an error or could not write a record,
// and whatever action and lib code reports itself (`captureServerException`,
// through the stand-in for "@sentry/node").
//
// Every report carries the trace id (cloudflare-bridge/worker/lib/trace.ts) as a tag, so the
// event leads to its webhook delivery, jobs and log lines:
// `node cloudflare-bridge/scripts/trace.mjs <trace id>`.

import * as Sentry from "@sentry/cloudflare";

import { resolveEnvironmentName } from "./environment";
import { traceLogFields } from "./trace";

/** The trace fields that become tags, searchable in Sentry. */
const TAGGED_TRACE_FIELDS = [
  "traceId",
  "origin",
  "jobId",
  "job",
  "topic",
  "webhookId",
  "shopDomain",
  "route",
] as const;

const environmentNameOf = (env: Env): string => {
  try {
    return resolveEnvironmentName(env);
  } catch {
    return env.ENVIRONMENT;
  }
};

/**
 * A failed database statement lists the row's values after its first line;
 * those are customer data, and for the credentials table access tokens.
 */
const firstLineOf = (text: string): string => text.split("\n")[0]!;

export const sentryOptionsOf = (env: Env): Sentry.CloudflareOptions => ({
  dsn: env.PUBLIC_SENTRY_DSN || undefined,
  environment: environmentNameOf(env),
  // Errors only: timings are in Workers Logs.
  tracesSampleRate: 0,
  // Events of the previous platform's backend carry the same environment
  // names; this tells the Worker's apart.
  initialScope: { tags: { platform: "cloudflare" } },
  // Nothing of the request or of the people behind it: bodies hold order and
  // customer data, a webhook's body and signature header among them.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  },
  // Log lines would travel as breadcrumbs, with whatever action code logs.
  // They are in Workers Logs, found by the event's trace id.
  beforeBreadcrumb: () => null,
  beforeSend(event) {
    for (const exception of event.exception?.values ?? []) {
      if (exception.value) exception.value = firstLineOf(exception.value);
    }
    if (event.message) event.message = firstLineOf(event.message);
    // A second guard, should a default of the SDK change.
    delete event.user;
    delete event.breadcrumbs;
    if (event.request) {
      event.request = {
        method: event.request.method,
        url: event.request.url?.split("?")[0],
      };
    }
    return event;
  },
});

export type ReportContext = {
  /** Where the error was met: `job`, `request`, `sync`, `action`. */
  source: string;
  /** More to find the event by; no customer data. */
  tags?: Record<string, string | number | undefined>;
  extra?: Record<string, unknown>;
};

const withReportScope = (context: ReportContext, send: () => void): void => {
  Sentry.withScope((scope) => {
    const traceFields = traceLogFields();
    for (const fieldName of TAGGED_TRACE_FIELDS) {
      const value = traceFields[fieldName];
      if (value !== undefined) scope.setTag(fieldName, String(value));
    }
    scope.setTag("source", context.source);
    for (const [name, value] of Object.entries(context.tags ?? {})) {
      if (value !== undefined) scope.setTag(name, String(value));
    }
    if (context.extra) scope.setExtras(context.extra);
    send();
  });
};

/** Report an error to Sentry, tagged with the running trace. */
export const reportError = (error: unknown, context: ReportContext): void => {
  withReportScope(context, () => {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error))
    );
  });
};

/** Report a failure there is no error object for. */
export const reportMessage = (
  message: string,
  context: ReportContext
): void => {
  withReportScope(context, () => {
    Sentry.captureMessage(firstLineOf(message), "error");
  });
};

/**
 * Action and lib code reads the previous platform's public variables from
 * `process.env`. They are set from the Worker's own vars, once per isolate.
 */
export const publishPublicVariables = (env: Env): void => {
  process.env.GADGET_PUBLIC_APP_ENV ??= environmentNameOf(env);
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("PUBLIC_") && typeof value === "string") {
      process.env[`GADGET_${name}`] ??= value;
    }
  }
};
