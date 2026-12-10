// Fills a Preview's dev database with the records of a Gadget DEVELOPMENT
// environment, so the admin app can be tested with real data before the
// Worker receives webhooks itself.
//
// It reads through Gadget's public GraphQL API (the fields that API exposes;
// never access tokens) and writes through the Preview's signed import routes
// (cloudflare-bridge/worker/app.ts), which store records with their ids and run no actions.
// Running it again updates the same rows.
//
// Usage:
//   node cloudflare-bridge/scripts/import-from-gadget.mjs [--environment <name>]
//     [--models <model>,shopifyProduct] [--dry-run]
//
// Needs GADGET_API_KEY_<ENVIRONMENT> and QUEUE_FORWARD_SECRET (or
// --secret-file <path>). Neither is printed.
//
// The production Gadget environment is refused: the script copies test data
// only.
//
// For an agent working on any app:
// - Run with `--dry-run` first: it lists each model and its record count and
//   writes nothing.
// - When a model fails, read the error first: the usual cause is a field of
//   the Gadget model that the Drizzle model file lacks or types differently.
//   Fix the model file, not this script.
// - Fields Gadget's API does not expose (access tokens, encrypted fields)
//   do not come over. The shop gets its token when the app is opened once in
//   the store.
// - Afterwards compare a few record counts with `probe.mjs findMany`.

import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  bridgeConfig,
  previewHostnameOf,
  SIGNATURE_HEADER,
} from "./bridge-config.mjs";

const GADGET_APP_SLUG = bridgeConfig.gadgetAppSlug;
const PREVIEW_URL_TEMPLATE = `https://${previewHostnameOf("{name}")}`;
const ALLOWED_ENVIRONMENTS = bridgeConfig.developmentPreviews;
const GADGET_PAGE_SIZE = 250;
const IMPORT_BATCH_SIZE = 100;
/** Models imported at the same time. */
const MODEL_CONCURRENCY = 4;
const PROGRESS_INTERVAL = 50_000;
const WRITE_ATTEMPTS = 4;
const RETRY_PAUSE_MILLISECONDS = 5000;

/** Models that are bookkeeping of the previous platform, not app data. */
const SKIPPED_MODELS = new Set([
  "session",
  "shopifySync",
  "shopifyGdprRequest",
]);

const TYPE_REFERENCE_SELECTION =
  "kind name ofType { kind name ofType { kind name ofType { kind name } } }";

/**
 * Node's fetch only honours HTTPS_PROXY when NODE_USE_ENV_PROXY is set at
 * start-up, so behind a proxy the script starts itself again with it.
 */
const restartBehindProxyIfNeeded = () => {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  if (!proxyUrl || process.env.NODE_USE_ENV_PROXY) return;
  const result = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  process.exit(result.status ?? 1);
};

const graphqlTypeName = (modelName) =>
  modelName[0].toUpperCase() + modelName.slice(1);

const namedTypeOf = (typeReference) => {
  let namedType = typeReference;
  while (namedType.ofType) namedType = namedType.ofType;
  return namedType;
};

const createGadgetClient = (environment) => {
  const variableName = `GADGET_API_KEY_${environment.toUpperCase().replace(/-/g, "_")}`;
  const apiKey = process.env[variableName];
  if (!apiKey) throw new Error(`Missing API key: set ${variableName}.`);
  const endpoint = `https://${GADGET_APP_SLUG}--${environment}.gadget.app/api/graphql`;

  return async (query, variables) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.errors?.length) {
      const messages = (body.errors ?? [])
        .map((error) => error.message)
        .join("; ");
      throw new Error(`Gadget answered HTTP ${response.status}: ${messages}`);
    }
    return body.data;
  };
};

const createPreviewClient = (previewUrl, secret) => async (path, payload) => {
  const body = JSON.stringify(payload);
  const timestamp = Date.now();
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  const response = await fetch(`${previewUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [SIGNATURE_HEADER]: `t=${timestamp},v1=${signature}`,
    },
    body,
  });
  if (!response.ok) {
    throw new Error(
      `Preview answered HTTP ${response.status} on ${path}: ${(await response.text()).slice(0, 200)}`
    );
  }
  return response.json();
};

/** Query field name of each model's list (`vendor` → `vendors`). */
const loadConnectionFieldNames = async (gadget) => {
  const data = await gadget(
    `{ __schema { queryType { fields { name args { name } type { ${TYPE_REFERENCE_SELECTION} } } } } }`
  );
  const connectionFieldByType = new Map();
  for (const field of data.__schema.queryType.fields) {
    const typeName = namedTypeOf(field.type).name ?? "";
    if (!typeName.endsWith("Connection")) continue;
    if (!field.args.some((argument) => argument.name === "first")) continue;
    connectionFieldByType.set(
      typeName.slice(0, -"Connection".length),
      field.name
    );
  }
  return connectionFieldByType;
};

/**
 * The GraphQL selection for a model: every stored field the Worker has that
 * Gadget's API exposes as a scalar, an enum or a stored file.
 */
const buildSelection = async (gadget, modelName, storedFieldNames) => {
  const data = await gadget(
    `{ __type(name: "${graphqlTypeName(modelName)}") { fields { name type { ${TYPE_REFERENCE_SELECTION} } } } }`
  );
  const graphqlFields = new Map(
    (data.__type?.fields ?? []).map((field) => [field.name, field])
  );
  const selection = [];
  const skipped = [];
  for (const fieldName of storedFieldNames) {
    const graphqlField = graphqlFields.get(fieldName);
    if (!graphqlField) {
      skipped.push(fieldName);
      continue;
    }
    const namedType = namedTypeOf(graphqlField.type);
    if (namedType.kind === "SCALAR" || namedType.kind === "ENUM") {
      selection.push(fieldName);
    } else if (namedType.name === "StoredFile") {
      selection.push(`${fieldName} { url fileName mimeType byteSize }`);
    } else {
      skipped.push(fieldName);
    }
  }
  return { selection, skipped };
};

const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Write one batch. Records that fail (the database reports overload under
 * sustained writes) are sent again, alone, after a pause.
 */
const writeBatch = async (preview, modelName, records) => {
  let pending = records;
  let written = 0;
  let failed = [];
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    let result;
    try {
      result = await preview("/api/internal/import/records", {
        model: modelName,
        records: pending,
      });
    } catch (error) {
      result = {
        written: 0,
        failed: pending.map((record) => ({
          id: record.id,
          message: error.message.slice(0, 200),
        })),
      };
    }
    written += result.written;
    failed = result.failed;
    if (failed.length === 0 || attempt === WRITE_ATTEMPTS) break;
    const failedIds = new Set(failed.map((failure) => String(failure.id)));
    pending = pending.filter((record) => failedIds.has(String(record.id)));
    if (pending.length === 0) break;
    await wait(RETRY_PAUSE_MILLISECONDS * attempt);
  }
  return { written, failed };
};

const importModel = async (context, modelName, storedFieldNames) => {
  const { gadget, preview, connectionFieldByType, dryRun } = context;
  const connectionField = connectionFieldByType.get(graphqlTypeName(modelName));
  if (!connectionField) return { status: "no list in the Gadget API" };

  const { selection, skipped } = await buildSelection(
    gadget,
    modelName,
    storedFieldNames
  );
  if (!selection.includes("id")) return { status: "no id field" };

  let after = null;
  let read = 0;
  let written = 0;
  const failures = [];
  for (;;) {
    const data = await gadget(
      `query ImportPage($after: String) { ${connectionField}(first: ${GADGET_PAGE_SIZE}, after: $after) { edges { node { ${selection.join(" ")} } } pageInfo { hasNextPage endCursor } } }`,
      { after }
    );
    const page = data[connectionField];
    const records = page.edges.map((edge) => edge.node);
    read += records.length;

    if (!dryRun) {
      // The batches of one page are written side by side.
      const batches = [];
      for (let start = 0; start < records.length; start += IMPORT_BATCH_SIZE) {
        batches.push(records.slice(start, start + IMPORT_BATCH_SIZE));
      }
      const results = await Promise.all(
        batches.map((batch) => writeBatch(preview, modelName, batch))
      );
      for (const result of results) {
        written += result.written;
        failures.push(...result.failed);
      }
    }
    if (
      read % PROGRESS_INTERVAL < records.length &&
      read >= PROGRESS_INTERVAL
    ) {
      console.log(`  ${modelName}: … ${read} read so far`);
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return { status: "ok", read, written, failures, skipped };
};

const main = async () => {
  restartBehindProxyIfNeeded();

  const { values: options } = parseArgs({
    options: {
      environment: { type: "string", default: bridgeConfig.defaultPreview },
      models: { type: "string" },
      "secret-file": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  if (!ALLOWED_ENVIRONMENTS.includes(options.environment)) {
    throw new Error(
      `Environment "${options.environment}" is not allowed; use one of ${ALLOWED_ENVIRONMENTS.join(", ")}. Production is never read.`
    );
  }
  const secret = options["secret-file"]
    ? readFileSync(options["secret-file"], "utf8").trim()
    : process.env.QUEUE_FORWARD_SECRET;
  if (!secret) {
    throw new Error("Set QUEUE_FORWARD_SECRET or pass --secret-file <path>.");
  }

  const previewUrl = PREVIEW_URL_TEMPLATE.replace(
    "{name}",
    options.environment
  );
  const gadget = createGadgetClient(options.environment);
  const preview = createPreviewClient(previewUrl, secret);

  const { models } = await preview("/api/internal/import/models", {});
  const connectionFieldByType = await loadConnectionFieldNames(gadget);
  const requestedModels = options.models
    ? options.models.split(",").map((name) => name.trim())
    : Object.keys(models).sort();

  console.log(
    `${options["dry-run"] ? "Counting" : "Importing"} from Gadget "${options.environment}" into ${previewUrl}`
  );
  const context = {
    gadget,
    preview,
    connectionFieldByType,
    dryRun: options["dry-run"],
  };
  let totalRead = 0;
  let totalWritten = 0;
  let totalFailed = 0;
  const importOne = async (modelName) => {
    if (!models[modelName]) {
      console.log(`  ${modelName}: not a model of the Worker, skipped`);
      return;
    }
    if (SKIPPED_MODELS.has(modelName)) return;
    let result;
    try {
      result = await importModel(
        context,
        modelName,
        Object.keys(models[modelName].fields)
      );
    } catch (error) {
      console.log(`  ${modelName}: FAILED: ${error.message.slice(0, 300)}`);
      totalFailed += 1;
      return;
    }
    if (result.status !== "ok") {
      console.log(`  ${modelName}: ${result.status}`);
      return;
    }
    totalRead += result.read;
    totalWritten += result.written;
    totalFailed += result.failures.length;
    if (result.read > 0 || result.failures.length > 0) {
      console.log(
        `  ${modelName}: read ${result.read}, written ${result.written}` +
          (result.failures.length
            ? `, failed ${result.failures.length} (first: id ${result.failures[0].id}: ${result.failures[0].message})`
            : "")
      );
    }
  };

  const pending = [...requestedModels];
  await Promise.all(
    Array.from({ length: MODEL_CONCURRENCY }, async () => {
      for (;;) {
        const modelName = pending.shift();
        if (modelName === undefined) return;
        await importOne(modelName);
      }
    })
  );
  console.log(
    `Done: read ${totalRead}, written ${totalWritten}, failed ${totalFailed}`
  );
  if (totalFailed > 0) process.exitCode = 1;
};

await main();
