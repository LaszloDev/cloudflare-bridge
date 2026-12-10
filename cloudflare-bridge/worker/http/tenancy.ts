// Turns the generated tenancy paths into a filter the query layer understands:
// `["order", "shopifyOrder", "shopId"]` becomes
// `{ order: { shopifyOrder: { shopId: { equals: shopId } } } }`.

import type { Filter } from "../runtime/filter";
import type { Grant } from "bridge-app/generated/permissions.generated";

const filterForPath = (segments: string[], shopId: string): Filter => {
  let filter: Record<string, unknown> = { equals: shopId };
  for (const segment of [...segments].reverse()) {
    filter = { [segment]: filter };
  }
  return filter;
};

/** null for an unfiltered grant (`true`). */
export const tenancyFilter = (grant: Grant, shopId: string): Filter | null => {
  if (grant === true) return null;
  const pathFilters = grant.map((segments) => filterForPath(segments, shopId));
  return pathFilters.length === 1 ? pathFilters[0]! : { OR: pathFilters };
};

/** AND of the caller's filter and the tenancy filter, skipping absent ones. */
export const combineFilters = (
  ...filters: (Filter | null | undefined)[]
): Filter | null => {
  const present = filters.filter(
    (filter): filter is Filter =>
      filter !== null &&
      filter !== undefined &&
      !(Array.isArray(filter) && filter.length === 0)
  );
  if (present.length === 0) return null;
  if (present.length === 1) return present[0]!;
  return { AND: present };
};
