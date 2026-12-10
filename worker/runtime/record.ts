// The `record` an action works on: a plain-looking object that also remembers
// the values it had when the action started, so `record.changed("field")` and
// `record.changes()` work inside `run` and inside `onSuccess`.

export type RecordData = Record<string, unknown>;

export type FieldChange = { current: unknown; previous: unknown };
export type FieldChangeCheck = FieldChange & { changed: boolean };

type RecordInternals = {
  modelName: string;
  /** Field values when the action started; empty for a new record. */
  original: RecordData;
  data: RecordData;
  /** False until the row exists in the database. */
  persisted: boolean;
  /** Belongs-to field name → its id field, e.g. `vendor` → `vendorId`. */
  linkFields: ReadonlyMap<string, string>;
};

const INTERNALS = Symbol("recordInternals");

export type TrackedRecord = RecordData & {
  /** True when the field's value differs from the start of the action. */
  changed(fieldName: string): boolean;
  /** All changed fields, or one field's change when a name is given. */
  changes(): Record<string, FieldChange>;
  changes(fieldName: string): FieldChangeCheck;
  getField(fieldName: string): unknown;
  setField(fieldName: string, value: unknown): void;
  toJSON(): RecordData;
};

const normalise = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.getTime();
  // Marked, so that an object never equals the text of its own JSON.
  if (typeof value === "object") return `json:${JSON.stringify(value)}`;
  return value;
};

/** Value equality as far as "did this field change" is concerned. */
export const isSameValue = (left: unknown, right: unknown): boolean =>
  normalise(left) === normalise(right);

const cloneValue = (value: unknown): unknown => {
  if (value instanceof Date) return new Date(value.getTime());
  if (value !== null && typeof value === "object") {
    return JSON.parse(JSON.stringify(value));
  }
  return value;
};

const snapshot = (data: RecordData): RecordData =>
  Object.fromEntries(
    Object.entries(data).map(([fieldName, value]) => [
      fieldName,
      cloneValue(value),
    ])
  );

const internalsOf = (record: object): RecordInternals => {
  const internals = (record as Record<symbol, unknown>)[INTERNALS];
  if (!internals) throw new Error("Not a runtime record");
  return internals as RecordInternals;
};

const METHOD_NAMES = new Set([
  "changed",
  "changes",
  "getField",
  "setField",
  "toJSON",
]);

export type CreateRecordOptions = {
  /** Existing row values; omit for a record that is being created. */
  existing?: RecordData;
  linkFields?: ReadonlyMap<string, string>;
};

/**
 * Wrap row data as a tracked record. With `existing`, the record starts equal
 * to the stored row; without it, the record is new and every field that gets
 * set counts as changed.
 */
export function createRecord(
  modelName: string,
  options: CreateRecordOptions = {}
): TrackedRecord {
  const internals: RecordInternals = {
    modelName,
    original: options.existing ? snapshot(options.existing) : {},
    data: options.existing ? { ...options.existing } : {},
    persisted: Boolean(options.existing),
    linkFields: options.linkFields ?? new Map(),
  };

  const storedName = (fieldName: string): string =>
    internals.linkFields.get(fieldName) ?? fieldName;

  const changeOf = (fieldName: string): FieldChangeCheck => {
    const name = storedName(fieldName);
    const current = internals.data[name] ?? null;
    const previous = internals.original[name] ?? null;
    return { changed: !isSameValue(current, previous), current, previous };
  };

  const methods = {
    changed: (fieldName: string) => changeOf(fieldName).changed,
    changes: (fieldName?: string) => {
      if (fieldName !== undefined) return changeOf(fieldName);
      const fieldNames = new Set([
        ...Object.keys(internals.data),
        ...Object.keys(internals.original),
      ]);
      const changedFields: Record<string, FieldChange> = {};
      for (const name of fieldNames) {
        const change = changeOf(name);
        if (change.changed) {
          changedFields[name] = {
            current: change.current,
            previous: change.previous,
          };
        }
      }
      return changedFields;
    },
    getField: (fieldName: string) => internals.data[fieldName],
    setField: (fieldName: string, value: unknown) => {
      internals.data[fieldName] = value;
    },
    toJSON: () => ({ ...internals.data }),
  };

  return new Proxy(internals.data, {
    get(target, property) {
      if (property === INTERNALS) return internals;
      if (typeof property === "string" && METHOD_NAMES.has(property)) {
        return methods[property as keyof typeof methods];
      }
      return Reflect.get(target, property);
    },
    set(target, property, value) {
      if (typeof property === "string" && METHOD_NAMES.has(property)) {
        throw new Error(`Cannot assign to record.${property}`);
      }
      return Reflect.set(target, property, value);
    },
  }) as TrackedRecord;
}

export const isTrackedRecord = (value: unknown): value is TrackedRecord =>
  typeof value === "object" &&
  value !== null &&
  (value as Record<symbol, unknown>)[INTERNALS] !== undefined;

export const recordModelName = (record: TrackedRecord): string =>
  internalsOf(record).modelName;

/** True when the row does not exist in the database yet. */
export const isNewRecord = (record: TrackedRecord): boolean =>
  !internalsOf(record).persisted;

/**
 * Called after the row was written. The record keeps its start-of-action
 * snapshot, so `changed()` still answers for `onSuccess`.
 */
export const markRecordPersisted = (record: TrackedRecord): void => {
  internalsOf(record).persisted = true;
};

/** Field values that differ from the start of the action, by stored name. */
export const changedValues = (record: TrackedRecord): RecordData => {
  const internals = internalsOf(record);
  const values: RecordData = {};
  for (const fieldName of Object.keys(internals.data)) {
    if (!isSameValue(internals.data[fieldName], internals.original[fieldName])) {
      values[fieldName] = internals.data[fieldName];
    }
  }
  return values;
};
