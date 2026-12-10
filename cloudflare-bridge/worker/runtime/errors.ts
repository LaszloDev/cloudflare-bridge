// Errors the runtime raises. Names follow the platform the action code was
// written for, so existing `catch` blocks and messages keep making sense.

/** A record that was expected to exist does not. */
export class RecordNotFoundError extends Error {
  readonly code = "GGT_RECORD_NOT_FOUND";
  constructor(modelName: string, description: string) {
    super(`${modelName} record not found: ${description}`);
    this.name = "RecordNotFoundError";
  }
}

export type ValidationIssue = { apiIdentifier: string; message: string };

/** A record failed its model's validations (required, unique). */
export class InvalidRecordError extends Error {
  readonly code = "GGT_INVALID_RECORD";
  readonly validationErrors: ValidationIssue[];
  constructor(modelName: string, validationErrors: ValidationIssue[]) {
    super(
      `${modelName} record is invalid: ` +
        validationErrors
          .map((issue) => `${issue.apiIdentifier} ${issue.message}`)
          .join(", ")
    );
    this.name = "InvalidRecordError";
    this.validationErrors = validationErrors;
  }
}

/** The caller asked for a model, field, action or operator that does not exist. */
export class RuntimeUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeUsageError";
  }
}

/** A record of another shop was touched inside a shop-scoped request. */
export class CrossShopAccessError extends Error {
  readonly code = "GGT_PERMISSION_DENIED";
  constructor(modelName: string) {
    super(`${modelName} record belongs to another shop`);
    this.name = "CrossShopAccessError";
  }
}
