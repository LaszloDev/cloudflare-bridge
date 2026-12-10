// Structured logger with the call shapes the action code uses:
// `logger.info("message")`, `logger.info({ fields }, "message")`,
// `logger.error({ error }, "message")`. Output goes to Workers Logs as JSON.
// Every line carries the fields of the running trace (cloudflare-bridge/worker/lib/trace.ts):
// the trace id, what started it, the job that is running.

import { traceLogFields } from "../lib/trace";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";

export type Logger = Record<LogLevel, (...parts: unknown[]) => void>;

const serialise = (value: unknown): unknown => {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Error);

const toEntry = (parts: unknown[]): Record<string, unknown> => {
  const [first, second] = parts;
  if (typeof first === "string") {
    return { message: first, ...(isPlainObject(second) ? second : {}) };
  }
  if (isPlainObject(first)) {
    const fields = Object.fromEntries(
      Object.entries(first).map(([key, value]) => [key, serialise(value)])
    );
    return typeof second === "string" ? { ...fields, message: second } : fields;
  }
  return { message: String(first), detail: serialise(second) };
};

const consoleMethod: Record<LogLevel, "debug" | "info" | "warn" | "error"> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
};

export const createLogger = (
  baseFields: Record<string, unknown> = {}
): Logger => {
  const write =
    (level: LogLevel) =>
    (...parts: unknown[]) => {
      console[consoleMethod[level]](
        JSON.stringify({
          level,
          ...traceLogFields(),
          ...baseFields,
          ...toEntry(parts),
        })
      );
    };
  return {
    trace: write("trace"),
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
};

/** For the Worker's own lines, outside action code. */
export const workerLogger = createLogger();

/**
 * An error's message as far as it may go into a log line: the first line
 * only. A failed database statement lists the row's values on the lines
 * after it, and those are customer data.
 */
export const logSafeErrorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

/**
 * What the layer below said about an error, for a log line: the first line of
 * the message of its `cause`. A failed database statement's own message is
 * "Failed query: <the statement>", whatever went wrong; the reason (a
 * constraint, or D1's "Too many API requests by single Worker invocation"
 * once an invocation has used up its queries) is the driver's error, kept as
 * the cause, and it names no row values.
 */
export const logSafeErrorCause = (error: unknown): string | undefined => {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  if (cause === undefined || cause === null) return undefined;
  return logSafeErrorMessage(cause);
};
