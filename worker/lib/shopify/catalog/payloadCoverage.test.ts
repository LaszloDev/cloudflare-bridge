// Shopify's documented sample payloads (payloads/samples-2026-10.json, from
// https://shopify.dev/docs/api/webhooks) run through the webhook mapping:
// every topic that writes a record must map its sample, and a snapshot records
// per model which payload keys are stored and which are dropped.

import { describe, expect, it } from "vitest";

import { getMetadata } from "../../../runtime/runtime";
import {
  mapPayload,
  type MappedRecord,
  type Payload,
} from "../webhooks/mapPayload";
import { handlingOf } from "../webhooks/topics";
import samples from "./payloads/samples-2026-10.json";

const metadata = getMetadata();
const context = { metadata, shopId: "1" };

type Coverage = { stored: Set<string>; dropped: Set<string> };

const collect = (
  record: MappedRecord,
  payload: Payload,
  coverage: Map<string, Coverage>
): void => {
  const model = metadata.get(record.model)!;
  const columnByField = new Map(
    [...model.stored.values()].map((field) => [field.name, field.column.name])
  );
  const entry = coverage.get(record.model) ?? {
    stored: new Set<string>(),
    dropped: new Set<string>(),
  };
  coverage.set(record.model, entry);
  for (const fieldName of Object.keys(record.fields)) {
    entry.stored.add(columnByField.get(fieldName)!);
  }
  for (const key of Object.keys(payload)) {
    if (
      ![...model.stored.values()].some((field) => field.column.name === key)
    ) {
      entry.dropped.add(key);
    }
  }
};

describe("Shopify's sample payloads", () => {
  const coverage = new Map<string, Coverage>();

  for (const [topic, sample] of Object.entries(samples)) {
    const handling = handlingOf(topic);
    if (handling?.kind !== "upsert") continue;

    it(`${topic} maps to a ${handling.resource.model} record`, () => {
      const record = mapPayload(context, handling.resource, sample as Payload);
      expect(record, topic).toBeDefined();
      expect(Object.keys(record!.fields).length).toBeGreaterThan(1);
      collect(record!, sample as Payload, coverage);
      for (const group of record!.children) {
        const nested = (sample as Payload)[
          handling.resource.children!.find(
            (child) => child.resource.model === group.model
          )!.payloadKey
        ];
        const nestedList = (
          Array.isArray(nested) ? nested : [nested]
        ) as Payload[];
        group.records.forEach((child, position) =>
          collect(child, nestedList[position] ?? {}, coverage)
        );
      }
    });
  }

  // The snapshot is the record of what each sample fills. A change in the
  // mapping, a model's columns or Shopify's samples shows up as a diff of it.
  it("stores the payload keys recorded in the snapshot", () => {
    const report = Object.fromEntries(
      [...coverage]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([model, entry]) => [
          model,
          {
            storedFromPayload: [...entry.stored].sort(),
            payloadKeysWithoutColumn: [...entry.dropped].sort(),
            columnsTheSampleDoesNotFill: [
              ...metadata.get(model)!.stored.values(),
            ]
              .map((field) => field.column.name)
              .filter((column) => !entry.stored.has(column))
              .sort(),
          },
        ])
    );
    expect(report).toMatchSnapshot();
  });
});
