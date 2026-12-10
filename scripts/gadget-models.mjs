// Shared by the scripts in this folder: loads every Gadget model definition
// from api/models/<model>/schema.gadget.ts.
//
// The schema files only use `import type`, so Node 22.18+ imports them as they
// are (older Node 22: run with --experimental-strip-types).

import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../..");

export const MODELS_DIRECTORY = path.join(REPOSITORY_ROOT, "api/models");

/** A Shopify-synced model: Gadget's connector owns part of its fields. */
export const isShopifyModel = (modelApiIdentifier) =>
  modelApiIdentifier.startsWith("shopify");

/**
 * Every model in api/models, sorted by api identifier.
 * Returns `{ apiIdentifier, schema }[]`, `schema` being the exported
 * `GadgetModel` object.
 */
export const loadGadgetModels = async () => {
  const modelApiIdentifiers = readdirSync(MODELS_DIRECTORY, {
    withFileTypes: true,
  })
    .filter((directoryEntry) => directoryEntry.isDirectory())
    .map((directoryEntry) => directoryEntry.name)
    .sort();

  const models = [];
  for (const apiIdentifier of modelApiIdentifiers) {
    const schemaPath = path.join(
      MODELS_DIRECTORY,
      apiIdentifier,
      "schema.gadget.ts"
    );
    const { schema } = await import(pathToFileURL(schemaPath).href);
    models.push({ apiIdentifier, schema });
  }
  return models;
};
