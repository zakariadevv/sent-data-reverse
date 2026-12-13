import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { createSdr } from "@sdr/core";
import { createFileAdapter } from "@sdr/core/file-adapter";
import { createSdrHandler } from "@sdr/core/http-handler";
import { createSdrAdmin } from "@sdr/admin";
import { createSdrAdminHandler } from "@sdr/admin/http-handler";
import { storeSchema } from "./schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const adminToken = process.env.SDR_ADMIN_TOKEN;
const dataDirectory = process.env.SDR_DATA_DIR || join(here, "var", "sdr-data");

if (!adminToken || adminToken.length < 32) {
  throw new Error("Set SDR_ADMIN_TOKEN to a random secret of at least 32 characters.");
}

const sdr = createSdr({
  schema: storeSchema,
  adapter: createFileAdapter({ directory: dataDirectory })
});

// Keep the management API on the server. The browser never receives this token.
const sdrApi = createSdrHandler({ sdr, token: adminToken });
const admin = createSdrAdmin({
  baseUrl: process.env.SDR_API_URL || `http://127.0.0.1:${port}`,
  token: adminToken
});

/**
 * IMPORTANT: Replace this demo authorization hook with your framework's
 * authenticated session and permission check before exposing the admin API.
 * The example deliberately denies access until the host app supplies a
 * verified request.session.user.canManageStore value.
 */
const adminApi = createSdrAdminHandler({
  admin,
  authorize: async (request) => request.session?.user?.canManageStore === true
});

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, `http://localhost:${port}`).pathname;

  if (pathname.startsWith("/sdr/admin-api")) {
    return adminApi(request, response);
  }
  if (pathname.startsWith("/sdr/")) {
    return sdrApi(request, response);
  }

  if (request.method === "GET" && pathname === "/") {
    const html = await readFile(join(here, "storefront.html"), "utf8");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return response.end(html);
  }

  if (request.method === "GET" && pathname === "/admin") {
    const html = await readFile(join(here, "admin.html"), "utf8");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return response.end(html);
  }

  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("Not found");
});

server.listen(port, () => {
  // No secrets are printed.
  console.log(`SDR e-commerce starter listening on http://localhost:${port}`);
  console.log(`Private SDR data directory: ${dataDirectory}`);
});
