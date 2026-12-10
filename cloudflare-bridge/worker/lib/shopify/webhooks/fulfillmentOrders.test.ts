// The fulfillment order ids a fulfillment order topic names, read from the
// payload text exactly as Shopify sends it.

import { describe, expect, it } from "vitest";

import { fulfillmentOrderIdsIn } from "./fulfillmentOrders";

describe("fulfillmentOrderIdsIn", () => {
  it("reads ids whose slashes Shopify escaped", () => {
    // fulfillment_orders/order_routing_complete, as Shopify delivered it.
    const payloadText = String.raw`{"fulfillment_order":{"id":"gid:\/\/shopify\/FulfillmentOrder\/8809452372273","status":"open"}}`;
    expect(fulfillmentOrderIdsIn(payloadText)).toEqual(["8809452372273"]);
  });

  it("reads ids without escaped slashes", () => {
    const payloadText = JSON.stringify({
      fulfillment_order: { id: "gid://shopify/FulfillmentOrder/760001" },
    });
    expect(fulfillmentOrderIdsIn(payloadText)).toEqual(["760001"]);
  });

  it("reads both sides of a split", () => {
    const payloadText = String.raw`{"split_line_items":[{"id":"gid:\/\/shopify\/FulfillmentOrderLineItem\/18576174416177","quantity":1}],"fulfillment_order":{"id":"gid:\/\/shopify\/FulfillmentOrder\/8809452372273","status":"open"},"remaining_fulfillment_order":{"id":"gid:\/\/shopify\/FulfillmentOrder\/8809460203825","status":"open"}}`;
    expect(fulfillmentOrderIdsIn(payloadText)).toEqual([
      "8809452372273",
      "8809460203825",
    ]);
  });

  it("reads the merged-away fulfillment orders a merge names by number", () => {
    // fulfillment_orders/merged, as Shopify delivered it: the merge intents
    // carry bare numeric ids, only the result carries a GID.
    const payloadText = String.raw`{"merge_intents":[{"fulfillment_order_id":8809452372273,"fulfillment_order_line_items":[]},{"fulfillment_order_id":8809460203825,"fulfillment_order_line_items":[]}],"fulfillment_order_merges":{"fulfillment_order":{"id":"gid:\/\/shopify\/FulfillmentOrder\/8809452372273","status":"open"}}}`;
    expect(fulfillmentOrderIdsIn(payloadText).sort()).toEqual([
      "8809452372273",
      "8809460203825",
    ]);
  });
});
