// `GET /api/files/<token>`: the address of a stored file (a file field's
// `url`, cloudflare-bridge/worker/runtime/files.ts). There is no session here: the address is
// opened as a link and read by jobs. The signed token is the permission, for
// the one object it names and until it expires
// (cloudflare-bridge/worker/lib/files/fileToken.ts).

import { Hono } from "hono";

import { readFileByToken } from "../runtime/files";

export const fileRoutes = new Hono<{ Bindings: Env }>();

/** A file name inside a quoted `content-disposition` value. */
const quotedFileName = (fileName: string): string =>
  fileName.replace(/[^A-Za-z0-9._-]/g, "_");

fileRoutes.get("/:token", async (context) => {
  if (!context.env.SHOPIFY_API_SECRET || !context.env.FILES) {
    return context.json({ error: "NOT_CONFIGURED" }, 503);
  }
  const object = await readFileByToken(context.env, context.req.param("token"));
  // One answer for a bad signature, an expired token and a deleted file.
  if (!object) return context.json({ error: "NOT_FOUND" }, 404);

  const fileName = quotedFileName(
    object.customMetadata?.fileName ?? object.key.split("/").pop() ?? "file"
  );
  return new Response(object.body, {
    headers: {
      "content-type":
        object.httpMetadata?.contentType ?? "application/octet-stream",
      "content-length": String(object.size),
      // Always a download: an uploaded file is never rendered on the app's
      // own address.
      "content-disposition": `attachment; filename="${fileName}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});
