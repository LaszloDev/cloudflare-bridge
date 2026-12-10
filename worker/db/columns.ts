// Column helpers shared by every model table, so the conventions live in one
// place:
//
//   - ids and foreign keys are INTEGER in the database and STRING in code,
//     the shape the action and lib code has always worked with
//   - timestamps are INTEGER epoch milliseconds in the database and Date in
//     code
//   - there are no REFERENCES constraints: a belongs-to link is a plain
//     indexed column, as it was before. Shopify data arrives out of order
//     (a line item before its product), and legacy rows may point at a parent
//     that no longer exists; both must still be storable.

import { customType, integer } from "drizzle-orm/sqlite-core";

const stringId = customType<{ data: string; driverData: number }>({
  dataType: () => "integer",
  fromDriver: (value) => String(value),
  toDriver: (value) => Number(value),
});

/** Primary key column `id`. */
export const id = () => stringId("id").primaryKey();

/** Belongs-to link column, e.g. `foreignId("app_vendor_id")`. */
export const foreignId = (columnName: string) => stringId(columnName);

/** Date/time column stored as epoch milliseconds. */
export const timestampMs = (columnName: string) =>
  integer(columnName, { mode: "timestamp_ms" });
