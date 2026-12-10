// Date-time values in `/api/gadget` answers. The Worker marks every real
// date (cloudflare-bridge/worker/http/dateWire.ts): a `Date` arrives as
// `{ "$date": "<ISO text>" }` and becomes a `Date` again here. No other
// string is touched, however much it looks like a date. An object the Worker
// wrapped as `{ "$literal": <object> }` is stored data that has a `$date` or
// `$literal` key of its own; it is unwrapped and not read as a date.

const DATE_KEY = "$date";
const LITERAL_KEY = "$literal";

const reviveMembers = (container: unknown[] | Record<string, unknown>) => {
  if (Array.isArray(container)) {
    for (let index = 0; index < container.length; index += 1) {
      container[index] = reviveMarkedDates(container[index]);
    }
  } else {
    for (const key of Object.keys(container)) {
      container[key] = reviveMarkedDates(container[key]);
    }
  }
  return container;
};

/**
 * Turn the marked dates of a parsed answer into `Date` objects. Works in
 * place on the parsed tree and returns it (or the Date that replaces it).
 */
export const reviveMarkedDates = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return reviveMembers(value);

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1) {
    const inner = record[keys[0]!];
    if (keys[0] === DATE_KEY && typeof inner === "string") {
      return new Date(inner);
    }
    if (
      keys[0] === LITERAL_KEY &&
      typeof inner === "object" &&
      inner !== null &&
      !Array.isArray(inner)
    ) {
      return reviveMembers(inner as Record<string, unknown>);
    }
  }
  return reviveMembers(record);
};
