// Keyset paging for `findMany`: a cursor names a row by its sort values and
// id, and a page is "the rows after (or before) that position" as a WHERE
// comparison. A row inserted or deleted between two page loads therefore
// neither repeats nor skips rows, and a deep page costs the same as the first.
//
// Positions follow SQLite's own order: NULL is the smallest value, so it
// comes first ascending and last descending.

import { and, asc, desc, or, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { RuntimeUsageError } from "./errors";
import type { RecordData } from "./record";

/** One ORDER BY term. The last key of a list is always the id, ascending. */
export type SortKey = {
  fieldName: string;
  column: AnyColumn;
  descending: boolean;
};

/** A sort value as the database holds it. */
export type CursorValue = string | number | null;

const isCursorValue = (value: unknown): value is CursorValue =>
  value === null ||
  typeof value === "string" ||
  (typeof value === "number" && Number.isFinite(value));

/** Ties a cursor to the sort it was made for. */
const signatureOf = (sortKeys: SortKey[]): string =>
  sortKeys
    .map((sortKey) => `${sortKey.descending ? "-" : ""}${sortKey.fieldName}`)
    .join(",");

const toBase64 = (text: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

const fromBase64 = (encoded: string): string => {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
};

/** The cursor of a loaded row; the row must hold every sort field. */
export const encodeCursor = (sortKeys: SortKey[], row: RecordData): string => {
  const values = sortKeys.map((sortKey) => {
    const value = row[sortKey.fieldName];
    const driverValue =
      value === null || value === undefined
        ? null
        : sortKey.column.mapToDriverValue(value);
    if (!isCursorValue(driverValue)) {
      throw new RuntimeUsageError(
        `Cannot page a list sorted by "${sortKey.fieldName}"`
      );
    }
    return driverValue;
  });
  return toBase64(JSON.stringify([signatureOf(sortKeys), ...values]));
};

/** The sort values a cursor holds, one per sort key. */
export const decodeCursor = (
  sortKeys: SortKey[],
  cursor: string
): CursorValue[] => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(fromBase64(cursor));
  } catch {
    throw new RuntimeUsageError(`Invalid cursor "${cursor}"`);
  }
  if (!Array.isArray(decoded)) {
    throw new RuntimeUsageError(`Invalid cursor "${cursor}"`);
  }
  const [signature, ...values] = decoded as unknown[];
  if (
    signature !== signatureOf(sortKeys) ||
    values.length !== sortKeys.length ||
    !values.every(isCursorValue) ||
    values[values.length - 1] === null
  ) {
    throw new RuntimeUsageError(
      `Invalid cursor "${cursor}" for this list and sort`
    );
  }
  return values as CursorValue[];
};

const isSame = (column: AnyColumn, value: CursorValue): SQL =>
  value === null ? sql`${column} is null` : sql`${column} = ${value}`;

/** Rows whose value sorts above `value`; NULL is below everything. */
const isGreater = (column: AnyColumn, value: CursorValue): SQL =>
  value === null ? sql`${column} is not null` : sql`${column} > ${value}`;

/** Rows whose value sorts below `value`; nothing is below NULL. */
const isSmaller = (column: AnyColumn, value: CursorValue): SQL | undefined =>
  value === null
    ? undefined
    : sql`(${column} < ${value} or ${column} is null)`;

/**
 * The rows on one side of a cursor position in the list's order. With
 * `inclusive`, the row at the position itself counts too.
 */
export const positionCondition = (
  sortKeys: SortKey[],
  values: CursorValue[],
  side: "after" | "before",
  inclusive = false
): SQL => {
  const sameAsCursor = sortKeys.map((sortKey, position) =>
    isSame(sortKey.column, values[position])
  );
  const alternatives: SQL[] = [];
  sortKeys.forEach((sortKey, position) => {
    const wantsGreater = (side === "after") !== sortKey.descending;
    const comparison = wantsGreater
      ? isGreater(sortKey.column, values[position])
      : isSmaller(sortKey.column, values[position]);
    if (!comparison) return;
    // Equal on every earlier key, past the cursor on this one.
    alternatives.push(and(...sameAsCursor.slice(0, position), comparison)!);
  });
  if (inclusive) alternatives.push(and(...sameAsCursor)!);
  return or(...alternatives) ?? sql`0`;
};

/** ORDER BY terms; `reversed` reads the list from its end. */
export const orderingOf = (sortKeys: SortKey[], reversed = false): SQL[] =>
  sortKeys.map((sortKey) =>
    sortKey.descending !== reversed
      ? desc(sortKey.column)
      : asc(sortKey.column)
  );
