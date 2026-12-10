#!/usr/bin/env node
// Shows what one cause set off in the Worker: the webhook delivery, the jobs,
// the syncs and the log lines that share a trace id (cloudflare-bridge/worker/lib/trace.ts).
//
//   node cloudflare-bridge/scripts/trace.mjs <id> [--hours 24] [--json]
//   node cloudflare-bridge/scripts/trace.mjs --failed [--hours 24]
//
// <id> is a trace id, a webhook id (X-Shopify-Webhook-Id), a job id, or
// `sync:<id>` for a shopifySync record. `--failed` lists the failed jobs,
// webhook deliveries and syncs of the last hours instead.
//
// When to use it, for an agent working on any app:
// - After a deploy or a test pass: `--failed` should list nothing new.
// - A webhook seems to have had no effect: give its webhook id, and read
//   whether it was received, which record it wrote and which jobs it queued.
// - A job failed or never ended: give its job id for the error and the log
//   lines of every attempt.
// - An API call answered wrongly: give the `x-trace-id` of the answer.
//
// Reads the DEV database (the Previews') through wrangler, and Workers Logs
// through the Cloudflare API. Needs CLOUDFLARE_API_TOKEN (D1 read, Workers
// Observability) and CLOUDFLARE_ACCOUNT_ID. Log lines are kept 7 days; the
// database rows are kept.

import { execFileSync } from "node:child_process";

import { bridgeConfig } from "./bridge-config.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const hours = Number(option("--hours", "24"));
const identifier = args.find(
  (argument, index) =>
    !argument.startsWith("--") && args[index - 1] !== "--hours"
);

if (!identifier && !flag("--failed")) {
  console.error(
    "Usage: node cloudflare-bridge/scripts/trace.mjs <id> | --failed  [--hours 24] [--json]"
  );
  process.exit(1);
}

/** Only letters, digits, `-`, `_`, `:` and `.` may reach a query. */
const safe = (value) => {
  if (!/^[A-Za-z0-9_:.-]{1,100}$/.test(value)) {
    throw new Error(`Not an id: ${value}`);
  }
  return value;
};

const queryDatabase = (command) => {
  const output = execFileSync(
    "npx",
    [
      "wrangler",
      "d1",
      "execute",
      bridgeConfig.databaseName,
      "--config",
      "wrangler.jsonc",
      "--remote",
      "--preview",
      "--json",
      "--command",
      command,
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  return JSON.parse(output)[0].results;
};

const queryLogs = async (filters, sinceMilliseconds) => {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token)
    return { lines: [], note: "no Cloudflare credentials" };
  const now = Date.now();
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/observability/telemetry/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        queryId: `${bridgeConfig.slug}-trace`,
        timeframe: { from: now - sinceMilliseconds, to: now },
        view: "events",
        limit: 2000,
        parameters: { datasets: ["cloudflare-workers"], filters },
      }),
    }
  );
  const body = await response.json();
  if (!response.ok) {
    return {
      lines: [],
      note: `log query answered ${response.status}: ${JSON.stringify(body.errors)}`,
    };
  }
  const events = body.result?.events?.events ?? [];
  return {
    lines: events
      .map((event) => ({
        timestamp: event.timestamp,
        ...(typeof event.source === "object"
          ? event.source
          : { message: String(event.source) }),
      }))
      .sort((left, right) => left.timestamp - right.timestamp),
    note: events.length === 2000 ? "first 2,000 lines only" : undefined,
  };
};

const time = (milliseconds) =>
  milliseconds
    ? new Date(Number(milliseconds))
        .toISOString()
        .replace("T", " ")
        .slice(0, 23)
    : "-";

const sinceMilliseconds = hours * 60 * 60 * 1000;

if (flag("--failed")) {
  const since = Date.now() - sinceMilliseconds;
  const failed = {
    jobs: queryDatabase(
      `select id, action, status, attempts, trace_id, substr(error,1,300) error, created_at from jobs where status = 'failed' and created_at >= ${since} order by created_at desc limit 100`
    ),
    webhooks: queryDatabase(
      `select id, topic, shop_domain, status, attempts, trace_id, substr(detail,1,300) detail, received_at from shopify_webhook_events where status = 'failed' and received_at >= ${since} order by received_at desc limit 100`
    ),
    syncs: queryDatabase(
      `select id, domain, json_extract(state,'$.created') state, error_message, json_extract(summary,'$.failureCount') failures, trace_id, created_at from shopify_sync where created_at >= ${since} and (json_extract(state,'$.created') = 'errored' or json_extract(summary,'$.failureCount') > 0) order by created_at desc limit 100`
    ),
  };
  if (flag("--json")) {
    console.log(JSON.stringify(failed, null, 1));
  } else {
    console.log(`Failed in the last ${hours} h`);
    console.log(`\nJobs (${failed.jobs.length})`);
    for (const job of failed.jobs)
      console.log(
        `  ${time(job.created_at)}  ${job.action}  attempts ${job.attempts}  trace ${job.trace_id}\n      ${job.error}`
      );
    console.log(`\nWebhook deliveries (${failed.webhooks.length})`);
    for (const event of failed.webhooks)
      console.log(
        `  ${time(event.received_at)}  ${event.topic}  ${event.shop_domain}  trace ${event.trace_id}\n      ${event.detail}`
      );
    console.log(`\nSyncs (${failed.syncs.length})`);
    for (const sync of failed.syncs)
      console.log(
        `  ${time(sync.created_at)}  sync ${sync.id}  ${sync.state}  failures ${sync.failures}  trace ${sync.trace_id}\n      ${sync.error_message ?? ""}`
      );
  }
  process.exit(0);
}

// Find the trace the id belongs to.
let traceId;
if (identifier.startsWith("sync:")) {
  const syncId = safe(identifier.slice(5));
  traceId = queryDatabase(
    `select trace_id from shopify_sync where id = '${syncId}'`
  )[0]?.trace_id;
} else {
  const id = safe(identifier);
  traceId =
    queryDatabase(
      `select trace_id from jobs where trace_id = '${id}' or id = '${id}' limit 1`
    )[0]?.trace_id ??
    queryDatabase(
      `select trace_id from shopify_webhook_events where trace_id = '${id}' or id = '${id}' limit 1`
    )[0]?.trace_id ??
    id;
}
if (!traceId) {
  console.error(
    `No trace found for ${identifier} (a record written before traces existed has none)`
  );
  process.exit(1);
}
safe(traceId);

const trace = {
  traceId,
  webhooks: queryDatabase(
    `select id, topic, shop_domain, status, attempts, substr(detail,1,500) detail, received_at, processed_at from shopify_webhook_events where trace_id = '${traceId}'`
  ),
  jobs: queryDatabase(
    `select id, parent_job_id, action, status, attempts, substr(params,1,200) params, substr(error,1,500) error, created_at, started_at, finished_at from jobs where trace_id = '${traceId}' order by created_at`
  ),
  syncs: queryDatabase(
    `select id, domain, json_extract(state,'$.created') state, error_message, summary, created_at from shopify_sync where trace_id = '${traceId}'`
  ),
  ...(await queryLogs(
    [{ key: "traceId", operation: "eq", type: "string", value: traceId }],
    Math.min(sinceMilliseconds, 7 * 24 * 60 * 60 * 1000)
  )),
};

if (flag("--json")) {
  console.log(JSON.stringify(trace, null, 1));
  process.exit(0);
}

console.log(`Trace ${traceId}`);
for (const event of trace.webhooks) {
  console.log(
    `\nWebhook ${event.topic}  ${event.shop_domain}  [${event.status}]  received ${time(event.received_at)}\n  ${event.detail ?? ""}`
  );
}
for (const sync of trace.syncs) {
  console.log(
    `\nSync ${sync.id}  ${sync.domain}  [${sync.state}]  ${sync.error_message ?? ""}\n  ${sync.summary}`
  );
}
console.log(`\nJobs (${trace.jobs.length})`);
for (const job of trace.jobs) {
  const duration =
    job.finished_at && job.started_at
      ? `${job.finished_at - job.started_at} ms`
      : "-";
  console.log(
    `  ${time(job.created_at)}  ${job.action}  [${job.status}]  attempts ${job.attempts}  ${duration}  ${job.params}${job.error ? `\n      ERROR ${job.error}` : ""}`
  );
}
console.log(
  `\nLog lines (${trace.lines.length})${trace.note ? `  (${trace.note})` : ""}`
);
for (const line of trace.lines) {
  const {
    timestamp,
    level,
    message,
    traceId: _traceId,
    origin,
    jobId,
    ...rest
  } = line;
  console.log(
    `  ${time(timestamp)}  ${String(level).padEnd(5)}  ${message ?? ""}  ${JSON.stringify(rest)}`
  );
}
