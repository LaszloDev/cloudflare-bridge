// Conversions from the value a webhook payload carries to the stored value,
// for fields where the two differ. Named in a catalog entry's `fromPayload`.

/**
 * Shopify sends some lists as one comma-separated string (`"oak, bed"`);
 * they are stored as a list (`["oak", "bed"]`). A value that is already a
 * list is kept.
 */
export const commaSeparatedList = (value: unknown): unknown =>
  typeof value === "string"
    ? value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : value;
