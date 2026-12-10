import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";

import * as schema from "bridge-app/db/schema";

export type Database = DrizzleD1Database<typeof schema>;

/** Typed Drizzle client over the Worker's D1 binding. Built per request. */
export const openDatabase = (env: Env): Database =>
  drizzle(env.DB, { schema });
