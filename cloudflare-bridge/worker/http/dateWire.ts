// How `/api/gadget` answers carry date-time values. JSON has no date type,
// and the browser does not know the schema, so the answer marks every real
// date: a `Date` travels as `{ "$date": "<ISO text>" }`, and the client shim
// (cloudflare-bridge/web/dateWire.ts) turns exactly those back into `Date` objects. A
// text or JSON value that merely looks like a date stays what it was.
//
// Stored JSON may itself hold an object with a `$date` (or `$literal`) key.
// Such an object travels wrapped, as `{ "$literal": <the object> }`, and the
// client unwraps it without reading it as a date, so no stored value changes
// shape on the way to the browser.

const DATE_KEY = "$date";
const LITERAL_KEY = "$literal";

const hasReservedKey = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.hasOwn(value, DATE_KEY) || Object.hasOwn(value, LITERAL_KEY));

/** `JSON.stringify` with every `Date` marked for the client shim. */
export const stringifyWithDates = (value: unknown): string => {
  // Objects this function made itself; their content is not looked at again.
  const wrappers = new WeakSet<object>();

  return JSON.stringify(value, function (
    this: Record<string, unknown>,
    key: string,
    serialized: unknown
  ) {
    if (wrappers.has(this)) return serialized;

    // `serialized` is what `toJSON` returned: for a Date, already its ISO
    // text. The holder still has the Date itself.
    if (this[key] instanceof Date) {
      // An invalid date serializes as null and stays null.
      if (typeof serialized !== "string") return serialized;
      const dateWrapper = { [DATE_KEY]: serialized };
      wrappers.add(dateWrapper);
      return dateWrapper;
    }

    if (hasReservedKey(serialized)) {
      const literalWrapper = { [LITERAL_KEY]: serialized };
      wrappers.add(literalWrapper);
      return literalWrapper;
    }
    return serialized;
  });
};
