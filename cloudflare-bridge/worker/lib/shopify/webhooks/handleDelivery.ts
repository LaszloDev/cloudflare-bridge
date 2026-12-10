// Applies one webhook delivery: finds the shop, picks the topic's handling
// and writes through the models' actions. Used by the queued job for a stored
// delivery and by the dry-run replay.

import { runModelAction, type Trigger } from "../../../runtime/actions";
import { maybeFindFirst } from "../../../runtime/query";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../../runtime/runtime";
import {
  executorOf,
  runInScope,
  type RuntimeScope,
} from "../../../runtime/scope";
import {
  deleteCredentials,
  findCredentialsByDomain,
  MissingShopCredentialsError,
} from "../credentials";
import {
  applyRecord,
  deleteRecordById,
  type CreateJournal,
  type RecordOutcome,
  type WorkBudget,
} from "./applyRecords";
import {
  fetchFulfillmentOrder,
  fetchFulfillmentOrdersOfOrder,
  fulfillmentOrderIdsIn,
} from "./fulfillmentOrders";
import { gidTypeOf, numericIdOf, type Payload } from "./mapPayload";
import { readRecord } from "./readRecord";
import type { ShopifyResource } from "../catalog";
import { handlingOf } from "./topics";

export type Delivery = {
  /** Client id of the Shopify app the delivery belongs to. */
  apiKey: string;
  shopDomain: string;
  topic: string;
  /** The request body, as received. */
  payloadText: string;
  /** When the change happened in Shopify, if the delivery says so. */
  triggeredAt?: Date | null;
};

export type DeliveryResult = {
  status: "processed" | "skipped";
  /** Why the delivery was skipped. */
  reason?: string;
  records: RecordOutcome[];
};

export type DeliveryOptions = {
  dryRun?: boolean;
  /** Unfinished create actions of the stored delivery (applyRecords.ts). */
  creates?: CreateJournal;
  /** What this invocation may still write (applyRecords.ts). */
  budget?: WorkBudget;
};

/**
 * How long after an uninstall Shopify may still accept the shop's token. A
 * delivery that young is tried again instead of being dismissed.
 */
const UNINSTALL_SETTLE_MILLISECONDS = 2 * 60 * 1000;

const skipped = (reason: string): DeliveryResult => ({
  status: "skipped",
  reason,
  records: [],
});

const processed = (records: RecordOutcome[]): DeliveryResult => ({
  status: "processed",
  records,
});

/**
 * The shop a delivery belongs to: the one that authorized this app, or, once
 * its credentials are gone (after an uninstall), the stored shop with that
 * domain.
 */
const resolveShopId = async (
  scope: RuntimeScope,
  delivery: Delivery
): Promise<string | undefined> => {
  const credentials = await findCredentialsByDomain(
    scope.runtime.database,
    delivery.apiKey,
    delivery.shopDomain
  );
  if (credentials) return credentials.shopId;
  const shop = await maybeFindFirst(executorOf(scope), "shopifyShop", {
    filter: { myshopifyDomain: { equals: delivery.shopDomain } },
    select: { id: true },
  });
  return shop ? String(shop.id) : undefined;
};

/**
 * Shopify signs a delivery's body, not its headers, so the topic could be
 * swapped on a body someone captured. A payload that names its own type must
 * be of the kind the topic delivers.
 */
const isOfResource = (payload: Payload, resource: ShopifyResource): boolean => {
  const namedType = gidTypeOf(payload.admin_graphql_api_id);
  return (
    namedType === undefined ||
    resource.gidType === undefined ||
    namedType === resource.gidType
  );
};

/**
 * True when Shopify still has the resource. Checked before a delete, so that
 * only a record Shopify really removed is deleted here.
 */
const existsInShopify = async (
  scope: RuntimeScope,
  resource: ShopifyResource,
  id: string
): Promise<boolean> => {
  if (!resource.gidType) return false;
  const data = await scope.connections.shopify.current!.graphql<{
    node: { id: string } | null;
  }>(`query ResourceExists($id: ID!) { node(id: $id) { id } }`, {
    id: `gid://shopify/${resource.gidType}/${id}`,
  });
  return data.node !== null;
};

/**
 * The shop removed the app. An uninstall revokes the shop's token, so the
 * delivery is believed only when Shopify refuses the stored token: a delivery
 * from before a reinstall, or one with a swapped topic, changes nothing.
 */
async function handleUninstall(
  scope: RuntimeScope,
  delivery: Delivery,
  shopId: string,
  trigger: Trigger,
  options: DeliveryOptions
): Promise<DeliveryResult> {
  const database = scope.runtime.database;
  const outcome: RecordOutcome = {
    model: "shopifyShop",
    id: shopId,
    action: "update",
  };
  if (options.dryRun) return processed([outcome]);

  const credentials = await findCredentialsByDomain(
    database,
    delivery.apiKey,
    delivery.shopDomain
  );
  if (credentials) {
    let tokenAccepted = true;
    try {
      await scope.connections.shopify.current!.graphql(`{ shop { id } }`);
    } catch (error) {
      // The Admin client forgets a token Shopify answers 401 for.
      if (!(error instanceof MissingShopCredentialsError)) throw error;
      tokenAccepted = false;
    }
    if (tokenAccepted) {
      const age = delivery.triggeredAt
        ? Date.now() - delivery.triggeredAt.getTime()
        : Number.POSITIVE_INFINITY;
      if (age < UNINSTALL_SETTLE_MILLISECONDS) {
        throw new Error(
          "Shopify still accepts the token of a shop it reports as uninstalled; trying again"
        );
      }
      return skipped(
        "Shopify still accepts the shop's token: the app is installed"
      );
    }
  }

  await deleteCredentials(database, delivery.apiKey, delivery.shopDomain);
  await runModelAction(scope, "shopifyShop", "uninstall", {
    id: shopId,
    input: { state: { created: "uninstalled" } },
    trigger,
  });
  return processed([outcome]);
}

async function handleInScope(
  scope: RuntimeScope,
  delivery: Delivery,
  options: DeliveryOptions
): Promise<DeliveryResult> {
  const handling = handlingOf(delivery.topic);
  if (!handling) return skipped("no handling for this topic yet");

  let payload: Payload;
  try {
    payload = JSON.parse(delivery.payloadText) as Payload;
  } catch {
    return skipped("the payload is not JSON");
  }

  const shopId = await resolveShopId(scope, delivery);
  if (!shopId) return skipped("the shop is not known in this environment");
  await scope.connections.shopify.setCurrentShop(shopId);

  const trigger: Trigger = {
    type: "shopify_webhook",
    topic: delivery.topic,
    shopId,
    payload,
  };
  const applyOptions = {
    trigger,
    dryRun: options.dryRun,
    creates: options.creates,
    budget: options.budget,
  };
  if (
    (handling.kind === "upsert" || handling.kind === "delete") &&
    !isOfResource(payload, handling.resource)
  ) {
    return skipped("the payload is not of the kind this topic delivers");
  }

  switch (handling.kind) {
    case "upsert": {
      const record = await readRecord(
        scope,
        shopId,
        handling.resource,
        payload
      );
      if (!record) return skipped("the payload has no id");
      const outcomes = await applyRecord(scope, record, applyOptions);
      const orderId = numericIdOf(payload.order_id);
      if (handling.withFulfillmentOrdersOfOrder && orderId) {
        for (const fulfillmentOrder of await fetchFulfillmentOrdersOfOrder(
          scope.connections.shopify.current!,
          shopId,
          orderId
        )) {
          outcomes.push(
            ...(await applyRecord(scope, fulfillmentOrder, applyOptions))
          );
        }
      }
      return processed(outcomes);
    }

    case "delete": {
      const id = numericIdOf(payload.id);
      if (!id) return skipped("the payload has no id");
      if (await existsInShopify(scope, handling.resource, id)) {
        return skipped("Shopify still has this record");
      }
      return processed(
        await deleteRecordById(scope, handling.resource, id, applyOptions)
      );
    }

    case "fulfillmentOrders": {
      const client = scope.connections.shopify.current!;
      const outcomes: RecordOutcome[] = [];
      for (const fulfillmentOrderId of fulfillmentOrderIdsIn(
        delivery.payloadText
      )) {
        const record = await fetchFulfillmentOrder(
          client,
          shopId,
          fulfillmentOrderId
        );
        if (record) {
          outcomes.push(...(await applyRecord(scope, record, applyOptions)));
        }
      }
      return outcomes.length > 0
        ? processed(outcomes)
        : skipped("the payload names no fulfillment order Shopify still has");
    }

    case "uninstall":
      return handleUninstall(scope, delivery, shopId, trigger, options);

    case "compliance": {
      if (options.dryRun) {
        return processed([
          { model: "shopifyGdprRequest", id: undefined, action: "create" },
        ]);
      }
      const request = await runModelAction(
        scope,
        "shopifyGdprRequest",
        "create",
        {
          input: { topic: delivery.topic, payload, shopId },
          trigger,
        }
      );
      return processed([
        {
          model: "shopifyGdprRequest",
          id: String(request.id),
          action: "create",
        },
      ]);
    }
  }
}

/** Apply one delivery in a scope of its own. */
export async function handleDelivery(
  env: Env,
  delivery: Delivery,
  options: DeliveryOptions = {}
): Promise<DeliveryResult> {
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime);
  return runInScope(scope, () => handleInScope(scope, delivery, options));
}
