#!/usr/bin/env node
// Calls the Worker's admin API (`POST /api/gadget`) on a Preview
// as an agent: `Authorization: Bearer <AGENT_API_KEY>` plus the shop in
// `X-Shopify-Shop-Domain` (cloudflare-bridge/worker/http/agentApiKey.ts).
//
//   node cloudflare-bridge/scripts/probe.mjs findMany shopifyShop --options '{"select":{"id":true,"name":true}}'
//   node cloudflare-bridge/scripts/probe.mjs findOne shopifyOrder --id 123 --select '{"id":true,"name":true}'
//   node cloudflare-bridge/scripts/probe.mjs action <model> update --id 5 --params '{"name":"X"}'
//   node cloudflare-bridge/scripts/probe.mjs globalAction <globalAction> --params '{"shopId":"1"}'
//
// What to look up with it, for an agent working on any app:
// - That a model reads at all: `findMany <model>` with `first: 1`. A 403 names
//   a missing read grant (the generated permissions), not a fault.
// - That the tenancy filter holds: the same read with `--shop` of another
//   shop is refused or returns none of the first shop's records.
// - A computed field or a relation: name it in `select`. An unknown field is
//   refused with its name, which shows what the settings still miss.
// - That an action runs as it did on Gadget: `action` or `globalAction`, then
//   read the record back. Every answer prints its trace id; `trace.mjs <id>`
//   shows the jobs and log lines the call set off.
// The model and action names are the app's own: the folders of `api/models/`
// and the files of `api/actions/`.
//
// Operations: findMany, findFirst, maybeFindFirst (--options), findOne,
// maybeFindOne (--id, --select), action <model> <action> (--id, --params,
// --select), globalAction <action> (--params). JSON values are given as
// strings; `--params @file.json` reads a file.
//
// Target: --preview <name> (default `defaultPreview` of worker/bridge.config.mts), or --url <base URL>;
// --shop <domain> (default `defaultShopDomain` of worker/bridge.config.mts).
//
// The key comes from env AGENT_API_KEY when set. Without it a placeholder is
// sent: the session's network proxy may replace the Authorization header for
// the Preview's host with the stored key. The key is never printed.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  bridgeConfig,
  isPreviewHostname,
  previewHostnameOf,
} from "./bridge-config.mjs";

// Node's own fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set; run
// again with it so the request goes through the proxy (which may hold the key).
if (
  (process.env.HTTPS_PROXY || process.env.https_proxy) &&
  !process.env.NODE_USE_ENV_PROXY
) {
  const child = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  process.exit(child.status ?? 1);
}

const READ_MANY = ["findMany", "findFirst", "maybeFindFirst"];
const READ_ONE = ["findOne", "maybeFindOne"];
const OPERATIONS = [...READ_MANY, ...READ_ONE, "action", "globalAction"];
const VALUE_FLAGS = [
  "--id",
  "--params",
  "--options",
  "--select",
  "--preview",
  "--url",
  "--shop",
];

const usage = () => {
  console.error(
    [
      "Usage: node cloudflare-bridge/scripts/probe.mjs <operation> <model|action> [<action>] [flags]",
      `  operations: ${OPERATIONS.join(", ")}`,
      "  flags: --id <id> --params <json> --options <json> --select <json>",
      "         --preview <name> --url <base> --shop <domain>",
    ].join("\n")
  );
  process.exit(1);
};

const args = process.argv.slice(2);
const flagValues = {};
const positional = [];
for (let index = 0; index < args.length; index += 1) {
  const argument = args[index];
  if (VALUE_FLAGS.includes(argument)) {
    if (index + 1 >= args.length) usage();
    flagValues[argument.slice(2)] = args[index + 1];
    index += 1;
  } else if (argument.startsWith("--")) {
    usage();
  } else {
    positional.push(argument);
  }
}

const parseJson = (name) => {
  const value = flagValues[name];
  if (value === undefined) return undefined;
  const text = value.startsWith("@")
    ? readFileSync(value.slice(1), "utf8")
    : value;
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(`--${name} is not valid JSON: ${error.message}`);
    process.exit(1);
  }
};

const [operation, first, second] = positional;
if (!OPERATIONS.includes(operation) || !first) usage();

let body;
if (READ_MANY.includes(operation)) {
  body = { operation, model: first, options: parseJson("options") };
} else if (READ_ONE.includes(operation)) {
  if (flagValues.id === undefined) usage();
  const select = parseJson("select");
  body = {
    operation,
    model: first,
    id: flagValues.id,
    ...(select ? { options: { select } } : {}),
  };
} else if (operation === "action") {
  if (!second) usage();
  body = {
    operation,
    model: first,
    action: second,
    id: flagValues.id,
    params: parseJson("params"),
    select: parseJson("select"),
  };
} else {
  body = { operation, action: first, params: parseJson("params") };
}

const preview = flagValues.preview ?? bridgeConfig.defaultPreview;
if (!/^[a-z0-9-]{1,63}$/.test(preview)) {
  console.error("--preview must be a Preview name");
  process.exit(1);
}
const baseUrl = (
  flagValues.url ?? `https://${previewHostnameOf(preview)}`
).replace(/\/+$/, "");
const shopDomain = flagValues.shop ?? bridgeConfig.defaultShopDomain;

// A key from the environment goes only to a Preview or to local dev, never
// to whatever host a mistyped --url names. Without one, a placeholder is sent
// for the proxy to replace (the proxy holds the key per host).
const agentApiKey = process.env.AGENT_API_KEY || "proxy-injected";
if (process.env.AGENT_API_KEY) {
  const { hostname } = new URL(baseUrl);
  const allowedHost =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    isPreviewHostname(hostname);
  if (!allowedHost) {
    console.error(
      `AGENT_API_KEY is only sent to a Preview (${previewHostnameOf("*")}) or localhost`
    );
    process.exit(1);
  }
}

const response = await fetch(`${baseUrl}/api/gadget`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${agentApiKey}`,
    "x-shopify-shop-domain": shopDomain,
    "content-type": "application/json",
  },
  body: JSON.stringify(body),
});

const text = await response.text();
console.error(
  `${response.status} ${response.statusText}  trace ${response.headers.get("x-trace-id") ?? "-"}`
);
try {
  console.log(JSON.stringify(JSON.parse(text), null, 2));
} catch {
  console.log(text);
}
process.exit(response.ok ? 0 : 1);
