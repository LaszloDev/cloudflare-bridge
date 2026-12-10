// Stand-in for the generated `@gadget-client/<app>` package and
// `.gadget/client/types`: the `Client` class plus the type names the admin
// app imports. The generated types are gone with the previous platform, so
// the app lists the names it imports in `worker/clientTypes.ts`, loose until
// the app is typed against the Drizzle schema.

export { Client } from "./client";
export type * from "bridge-app/clientTypes";
