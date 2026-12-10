// What an app tells the bridge about itself: the lists a Gadget app kept in
// its model, route and trigger definitions, which nothing can read from the
// app's files. The app exports them as `settings` from its settings module
// (the build's `bridge-app/settings`); the bridge reads them here.
//
// The bridge's modules import the app's settings and the settings import the
// bridge, so the bridge reads them inside functions only, never while a
// module loads. For the same reason a setting that is built with bridge code
// (`computedFields`) is a function.

import type { Database } from "../db/client";
import type { ModelMetadata } from "./metadata";
import type { QueryExecutor } from "./query";
import type { RecordData } from "./record";

/** A value derived on read, with no column of its own. */
export type ComputedField = {
  /** Stored fields of the row the computation needs. */
  requires: string[];
  /** Sets the field on every given row, in one query for all of them. */
  resolve: (
    executor: QueryExecutor,
    model: ModelMetadata,
    rows: RecordData[]
  ) => Promise<void>;
};

export type FileFieldSettings = {
  /** The field's `allowPublicAccess` in its `schema.gadget.ts`. */
  publicAccess: boolean;
  /**
   * First part of the key of the field's objects. A field without one takes
   * no uploads.
   */
  useCase?: string;
};

/** Who may call a route of `api/routes/`. */
export type RouteAccess = "appProxy" | "public";

/** A job a schedule queues. */
export type ScheduledJob = { action: string; params?: Record<string, unknown> };

export type JobHandler = (
  env: Env,
  params: Record<string, unknown>
) => Promise<unknown>;

export type StaffMember = {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
};

/** What `remember` writes. A field left out keeps its stored value. */
export type StaffMemberDetails = {
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /**
   * False for a person who is no staff member of the shop at Shopify (an
   * account made by hand, the service user). Left out for a real one.
   */
  shopifyStaff?: false;
};

/**
 * The app's list of the people who work with it, one record per person and
 * shop, with the Shopify staff id as the record's id. The bridge keeps
 * accounts, sign-in and the recipient guard of Preview emails on it.
 */
export type StaffDirectory = {
  /**
   * Store what is known of a person; makes the record when it is missing.
   * `api` is the `api` of the running scope.
   */
  remember(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api: any,
    shopId: string,
    staffId: string,
    details: StaffMemberDetails
  ): Promise<void>;
  /** The person's record in the shop; null when there is none. */
  find(
    database: Database,
    shopId: string,
    staffId: string
  ): Promise<StaffMember | null>;
  /** Whether any shop has a record with this id. */
  exists(database: Database, staffId: string): Promise<boolean>;
  /** The shop's Shopify staff members (not the people added by hand). */
  shopifyStaffOfShop(database: Database, shopId: string): Promise<StaffMember[]>;
  /** Of the given addresses (trimmed, lower case), those of staff of any shop. */
  emailsAmong(database: Database, emails: string[]): Promise<Set<string>>;
  /** The address of the person with this id; null when there is none. */
  emailOf(database: Database, staffId: string): Promise<string | null>;
};

export type BridgeSettings = {
  /** Model → field → how it is computed (the app's `.gelly` field files). */
  computedFields: () => Record<string, Record<string, ComputedField>>;
  /** Model → file field → its settings. */
  fileFields: Record<string, Record<string, FileFieldSettings>>;
  /** `<METHOD> <path>` → who may call it. Unlisted routes are `appProxy`. */
  routeAccess: Record<string, RouteAccess>;
  /**
   * Model → the link paths from it to its shop's id, for models that belong
   * to a shop without a `shop` link of their own and whose grant in the
   * permissions file has no filter.
   */
  tenancyPaths: Record<string, string[][]>;
  /**
   * Cron expression → the job it queues. Each expression must also be in
   * `triggers.crons` of wrangler.jsonc. The bridge's own two schedules
   * (cloudflare-bridge/worker/scheduled.ts) are not listed here.
   */
  schedules: Record<string, ScheduledJob>;
  /** Jobs of the app that are not actions, by job name. */
  jobs: Record<string, JobHandler>;
  /**
   * Jobs that read every shop of the database unless their params name one
   * (`shopId`). Previews share one database, so a run started by hand on a
   * Preview must name its shop.
   */
  jobsNeedingShopOnPreview: string[];
  staff: StaffDirectory;
};
