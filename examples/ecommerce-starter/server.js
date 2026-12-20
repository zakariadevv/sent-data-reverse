import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createHmac, randomBytes, timingSafeEqual
} from "node:crypto";
import { createSdr } from "@sdr/core";
import { serializeStoreBackup, restoreStoreBackup } from "./backup.js";
import { createFileAdapter } from "@sdr/core/file-adapter";
import { createSdrHandler } from "@sdr/core/http-handler";
import { createSdrAdmin } from "@sdr/admin";
import { createSdrAdminHandler } from "@sdr/admin/http-handler";
import { storeSchema } from "./schema.js";
import { createLoginRateLimiter } from "./login-rate-limiter.js";
import { createLocalImageStorageAdapter } from "./image-storage.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}
const adminToken = process.env.SDR_ADMIN_TOKEN;
const adminPassword = process.env.SDR_DEMO_PASSWORD;
const sessionSecret = process.env.SDR_SESSION_SECRET;
const dataDirectory = process.env.SDR_DATA_DIR || join(here, "var", "sdr-data");
const isProduction = process.env.NODE_ENV === "production";
function readPositiveSafeInteger(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}
const HTTP_HEADERS_TIMEOUT_MS = readPositiveSafeInteger("SDR_HTTP_HEADERS_TIMEOUT_MS", 60_000);
const HTTP_REQUEST_TIMEOUT_MS = readPositiveSafeInteger("SDR_HTTP_REQUEST_TIMEOUT_MS", 120_000);
const HTTP_KEEP_ALIVE_TIMEOUT_MS = readPositiveSafeInteger("SDR_HTTP_KEEP_ALIVE_TIMEOUT_MS", 5_000);
if (HTTP_HEADERS_TIMEOUT_MS > HTTP_REQUEST_TIMEOUT_MS) {
  throw new Error("SDR_HTTP_HEADERS_TIMEOUT_MS must not exceed SDR_HTTP_REQUEST_TIMEOUT_MS.");
}
const SESSION_TTL_MS = readPositiveSafeInteger("SDR_SESSION_TTL_MS", 8 * 60 * 60 * 1000);
const IMAGE_MAX_BYTES = readPositiveSafeInteger("SDR_IMAGE_MAX_BYTES", 5 * 1024 * 1024);
const IMAGE_MAX_COUNT = readPositiveSafeInteger("SDR_IMAGE_MAX_COUNT", 1000);
const IMAGE_MAX_TOTAL_BYTES = readPositiveSafeInteger("SDR_IMAGE_MAX_TOTAL_BYTES", 500 * 1024 * 1024);
const SESSION_MAX_ACTIVE = readPositiveSafeInteger("SDR_SESSION_MAX_ACTIVE", 10_000);
const sessions = new Map();
const LOGIN_MAX_ATTEMPTS = 5;
const loginRateLimiter = createLoginRateLimiter({
  windowMs: readPositiveSafeInteger("SDR_LOGIN_WINDOW_MS", 15 * 60 * 1000),
  maxAttempts: 5,
  maxTrackedAddresses: readPositiveSafeInteger("SDR_LOGIN_MAX_TRACKED_ADDRESSES", 10_000)
});

if (!adminToken || adminToken.length < 32) {
  throw new Error("Set SDR_ADMIN_TOKEN to a random secret of at least 32 characters.");
}
if (!adminPassword || adminPassword.length < 16) {
  throw new Error("Set SDR_DEMO_PASSWORD to a demo password of at least 16 characters.");
}
if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("Set SDR_SESSION_SECRET to a random secret of at least 32 characters.");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}
function signSession(id) {
  return createHmac("sha256", sessionSecret).update(id).digest("base64url");
}
function parseCookies(header = "") {
  const cookies = Object.create(null);
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    const value = part.slice(index + 1).trim();
    cookies[key] = Object.hasOwn(cookies, key) ? null : value;
  }
  return cookies;
}
function attachSession(request, response) {
  const cookies = parseCookies(request.headers.cookie);
  if (!Object.hasOwn(cookies, "sdr_demo_session")) return;
  const cookie = cookies.sdr_demo_session;
  if (typeof cookie !== "string" || !cookie) {
    setSessionCookie(response, "", 0);
    return;
  }
  const separator = cookie.indexOf(".");
  const id = separator < 0 ? "" : cookie.slice(0, separator);
  const signature = separator < 0 ? "" : cookie.slice(separator + 1);
  const validCookieShape = /^[A-Za-z0-9_-]{43}$/.test(id)
    && /^[A-Za-z0-9_-]{43}$/.test(signature)
    && separator === cookie.lastIndexOf(".");
  if (!validCookieShape || !safeEqual(signature, signSession(id))) {
    setSessionCookie(response, "", 0);
    return;
  }
  const session = sessions.get(id);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(id);
    setSessionCookie(response, "", 0);
    return;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  setSessionCookie(response, `${id}.${signature}`, Math.ceil(SESSION_TTL_MS / 1000));
  request.session = { user: { canManageStore: true }, csrfToken: session.csrfToken, id };
}
function loginRateLimitKey(request) {
  return request.socket.remoteAddress || "unknown";
}
function getLoginAttemptState(request) {
  return loginRateLimiter.getState(loginRateLimitKey(request));
}
function makeSessionCapacity() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(id);
  }
  if (sessions.size < SESSION_MAX_ACTIVE) return { available: true };
  const nextAvailableAt = Math.min(...[...sessions.values()].map(session => session.expiresAt));
  return { available: false, retryAfter: Math.max(1, Math.ceil((nextAvailableAt - now) / 1000)) };
}
function setSessionCookie(response, value, maxAge) {
  response.setHeader("set-cookie",
    `sdr_demo_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isProduction ? "; Secure" : ""}`);
}
async function readForm(request, limit = 4096) {
  const contentType = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    const error = new Error("Form requests must use application/x-www-form-urlencoded.");
    error.statusCode = 415;
    throw error;
  }
  let body = "";
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Form is too large.");
      error.statusCode = 413;
      throw error;
    }
    body += chunk;
  }
  return new URLSearchParams(body);
}
async function readJsonBody(request, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("Backup file exceeds the 1 MiB limit.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const bytes = Buffer.concat(chunks, size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text);
  }
  catch {
    const error = new Error("Backup must contain valid UTF-8 JSON.");
    error.statusCode = 400;
    throw error;
  }
}
async function readImageBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("Image upload exceeds the configured size limit.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
function sendJson(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(JSON.stringify(value));
}
function loginPage(message = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SDR demo login</title><style>body{font:16px system-ui;max-width:420px;margin:4rem auto;padding:1rem}label,input,button{display:block;width:100%;box-sizing:border-box;margin:.8rem 0;padding:.7rem}button{cursor:pointer}</style></head><body><h1>Store admin login</h1><p>Local demonstration login. Use the password configured in SDR_DEMO_PASSWORD.</p><p role="alert">${message}</p><form method="post" action="/admin/login"><label>Demo password<input type="password" name="password" required autocomplete="current-password"></label><button type="submit">Sign in</button></form></body></html>`;
}

const sdr = createSdr({
  schema: storeSchema,
  adapter: createFileAdapter({ directory: dataDirectory })
});
const sdrApi = createSdrHandler({ sdr, token: adminToken });
const imageStorage = createLocalImageStorageAdapter({
  directory: process.env.SDR_IMAGE_DIR || join(dataDirectory, "images"),
  maxBytes: IMAGE_MAX_BYTES,
  maxImages: IMAGE_MAX_COUNT,
  maxTotalBytes: IMAGE_MAX_TOTAL_BYTES
});
const admin = createSdrAdmin({
  baseUrl: process.env.SDR_API_URL || `http://127.0.0.1:${port}`,
  token: adminToken
});
const adminApi = createSdrAdminHandler({
  admin,
  authorize: async (request) => {
    if (request.session?.user?.canManageStore !== true) return false;
    if (["PUT", "DELETE"].includes(request.method)) {
      const supplied = request.headers["x-csrf-token"];
      return typeof supplied === "string" && safeEqual(supplied, request.session.csrfToken);
    }
    return true;
  }
});

const server = createServer(async (request, response) => {
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  response.setHeader("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (isProduction) response.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
  try {
    const url = new URL(request.url, `http://localhost:${port}`);
    const pathname = url.pathname;
    attachSession(request, response);
    if (pathname === "/health/live" || pathname === "/health/ready") {
      if (request.method !== "GET") {
        response.setHeader("allow", "GET");
        return sendJson(response, 405, { error: "Method not allowed." });
      }
      if (pathname === "/health/live") {
        return sendJson(response, 200, { status: "ok" });
      }
      try {
        await Promise.all([
          sdr.value("store.name"),
          imageStorage.usage()
        ]);
        return sendJson(response, 200, { status: "ready" });
      } catch {
        return sendJson(response, 503, { status: "not_ready" });
      }
    }

    if (pathname === "/sdr/images" && request.method === "POST") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      const csrf = request.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !safeEqual(csrf, request.session.csrfToken)) return sendJson(response, 403, { error: "Invalid CSRF token." });
      const contentType = String(request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(contentType)) return sendJson(response, 415, { error: "Only JPEG, PNG, GIF, and WebP images are accepted." });
      try {
        const bytes = await readImageBody(request, IMAGE_MAX_BYTES);
        const saved = await imageStorage.put({ bytes, contentType });
        return sendJson(response, 201, saved);
      } catch (error) {
        return sendJson(response, error.statusCode || 400, { error: error.message || "Image upload failed." });
      }
    }
    if (pathname === "/admin/images" && request.method === "GET") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      const [images, catalog] = await Promise.all([
        imageStorage.list(),
        sdr.value("products.catalog")
      ]);
      const productsByImage = new Map();
      for (const product of catalog) {
        if (typeof product.imageUrl !== "string") continue;
        const products = productsByImage.get(product.imageUrl) || [];
        products.push({ id: product.id, name: product.name });
        productsByImage.set(product.imageUrl, products);
      }
      return sendJson(response, 200, {
        images: images.map(image => {
          const products = productsByImage.get(image.url) || [];
          return {
            ...image,
            productIds: products.map(product => product.id),
            products
          };
        })
      });
    }
    const deleteImageMatch = pathname.match(/^[/]admin[/]images[/]([^/]+)$/);
    if (deleteImageMatch && request.method === "DELETE") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      const csrf = request.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !safeEqual(csrf, request.session.csrfToken)) {
        return sendJson(response, 403, { error: "Invalid CSRF token." });
      }
      const imageUrl = "/media/" + deleteImageMatch[1];
      const catalog = await sdr.value("products.catalog");
      const references = catalog
        .filter(product => product.imageUrl === imageUrl)
        .map(product => product.id);
      if (references.length) {
        return sendJson(response, 409, {
          error: "Image is still assigned to one or more products.",
          code: "SDR_IMAGE_IN_USE",
          productIds: references
        });
      }
      const deleted = await imageStorage.delete(deleteImageMatch[1]);
      if (!deleted) return sendJson(response, 404, { error: "Image not found." });
      return sendJson(response, 200, { deleted: true });
    }
    const mediaMatch = pathname.match(/^[/]media[/]([^/]+)$/);
    if (mediaMatch && request.method === "GET") {
      const media = await imageStorage.get(mediaMatch[1]);
      if (!media) return sendJson(response, 404, { error: "Image not found." });
      response.writeHead(200, {
        "content-type": media.contentType,
        "content-length": media.bytes.length,
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
        "content-disposition": `inline; filename="${mediaMatch[1]}"`
      });
      return response.end(media.bytes);
    }
    if (pathname === "/admin/login" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return response.end(loginPage());
    }
    if (pathname === "/admin/login" && request.method === "POST") {
      const { key, state, resetAt } = getLoginAttemptState(request);
      if (!state || state.count >= LOGIN_MAX_ATTEMPTS) {
        const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
        response.setHeader("retry-after", String(retryAfter));
        response.writeHead(429, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return response.end(loginPage("Too many login attempts. Try again later."));
      }
      const form = await readForm(request);
      const passwords = form.getAll("password");
      const hasOnlyPasswordField = [...form.keys()].every(name => name === "password");
      if (!hasOnlyPasswordField || passwords.length !== 1 || !safeEqual(passwords[0], adminPassword)) {
        loginRateLimiter.recordFailure(state);
        response.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return response.end(loginPage("Incorrect password."));
      }
      loginRateLimiter.clear(key);
      const capacity = makeSessionCapacity();
      if (!capacity.available) {
        response.setHeader("retry-after", String(capacity.retryAfter));
        response.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return response.end(loginPage("The demo session capacity is full. Try again later."));
      }
      const id = randomBytes(32).toString("base64url");
      const csrfToken = randomBytes(32).toString("base64url");
      sessions.set(id, { csrfToken, expiresAt: Date.now() + SESSION_TTL_MS });
      setSessionCookie(response, `${id}.${signSession(id)}`, Math.ceil(SESSION_TTL_MS / 1000));
      response.writeHead(303, { location: "/admin", "cache-control": "no-store" });
      return response.end();
    }
    if (pathname === "/admin/logout" && request.method === "POST") {
      const form = await readForm(request);
      const csrfTokens = form.getAll("csrfToken");
      const hasOnlyCsrfField = [...form.keys()].every(name => name === "csrfToken");
      const supplied = csrfTokens.length === 1 && hasOnlyCsrfField ? csrfTokens[0] : null;
      if (!request.session || typeof supplied !== "string" || !safeEqual(supplied, request.session.csrfToken)) {
        return sendJson(response, 403, { error: "Invalid CSRF token." });
      }
      sessions.delete(request.session.id);
      setSessionCookie(response, "", 0);
      response.writeHead(303, { location: "/admin/login", "cache-control": "no-store" });
      return response.end();
    }
    if (pathname === "/admin/backup" && request.method === "GET") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      let serialized;
      try {
        serialized = await serializeStoreBackup({ sdr });
      } catch (error) {
        return sendJson(response, error.statusCode || 500, {
          error: error.statusCode === 413
            ? "Store backup exceeds the 1 MiB download limit."
            : "Store backup could not be generated."
        });
      }
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="sdr-store-backup.json"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      });
      return response.end(serialized);
    }
    if (pathname === "/admin/restore" && request.method === "POST") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      const csrf = request.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !safeEqual(csrf, request.session.csrfToken)) {
        return sendJson(response, 403, { error: "Invalid CSRF token." });
      }
      if (String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return sendJson(response, 415, { error: "Restore requires an application/json backup." });
      }
      try {
        const backup = await readJsonBody(request);
        const result = await restoreStoreBackup({ sdr, schema: storeSchema, backup });
        return sendJson(response, 200, { restored: true, ...result });
      } catch (error) {
        const statusCode = error.statusCode || 500;
        return sendJson(response, statusCode, {
          error: statusCode >= 500 ? "Backup restore failed because the storage operation could not be completed." : error.message || "Backup restore failed."
        });
      }
    }
    if (pathname === "/admin/image-usage" && request.method === "GET") {
      if (request.session?.user?.canManageStore !== true) return sendJson(response, 401, { error: "Unauthorized" });
      const [usage, images, catalog] = await Promise.all([
        imageStorage.usage(),
        imageStorage.list(),
        sdr.value("products.catalog")
      ]);
      const localImageUrls = new Set(images.map(image => image.url));
      const assignedUrls = new Set(catalog
        .filter(product => typeof product.imageUrl === "string" && localImageUrls.has(product.imageUrl))
        .map(product => product.imageUrl));
      const usedImages = images.filter(image => assignedUrls.has(image.url)).length;
      const productAssignments = catalog.filter(product => localImageUrls.has(product.imageUrl)).length;
      const isValidExternalImageUrl = value => {
        if (typeof value !== "string" || !value) return false;
        try {
          const parsed = new URL(value);
          return parsed.protocol === "https:" && !parsed.username && !parsed.password;
        } catch {
          return false;
        }
      };
      const externalImageAssignments = catalog.filter(product =>
        isValidExternalImageUrl(product.imageUrl)
      ).length;
      const invalidImageAssignments = catalog.filter(product =>
        typeof product.imageUrl === "string" && product.imageUrl.length > 0 &&
        !localImageUrls.has(product.imageUrl) && !isValidExternalImageUrl(product.imageUrl)
      ).length;
      const productsWithImages = catalog.filter(product =>
        localImageUrls.has(product.imageUrl) || isValidExternalImageUrl(product.imageUrl)
      ).length;
      return sendJson(response, 200, {
        ...usage,
        usedImages,
        unusedImages: images.length - usedImages,
        productAssignments,
        externalImageAssignments,
        invalidImageAssignments,
        productsWithImages,
        productsWithoutImages: catalog.length - productsWithImages,
        maxImages: IMAGE_MAX_COUNT,
        maxTotalBytes: IMAGE_MAX_TOTAL_BYTES,
        maxBytesPerImage: IMAGE_MAX_BYTES
      });
    }
    if (pathname === "/admin/csrf" && request.method === "GET") {
      if (!request.session) return sendJson(response, 401, { error: "Unauthorized" });
      return sendJson(response, 200, { csrfToken: request.session.csrfToken });
    }
    if (pathname === "/admin" && request.method === "GET") {
      if (!request.session) {
        response.writeHead(303, { location: "/admin/login", "cache-control": "no-store" });
        return response.end();
      }
      const html = await readFile(join(here, "admin.html"), "utf8");
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return response.end(html);
    }
    if (pathname === "/admin-entry.js" && request.method === "GET") {
      const js = await readFile(join(here, "admin-entry.js"), "utf8");
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return response.end(js);
    }
    if (pathname === "/sdr/client.js" && request.method === "GET") {
      const js = await readFile(join(here, "../../packages/client/src/index.js"), "utf8");
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return response.end(js);
    }
    if (pathname === "/sdr/admin-ui.js" && request.method === "GET") {
      const js = await readFile(join(here, "../../packages/admin-ui/src/index.js"), "utf8");
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return response.end(js);
    }
    if (pathname === "/sdr/admin-ui.css" && request.method === "GET") {
      const css = await readFile(join(here, "../../packages/admin-ui/src/styles.css"), "utf8");
      response.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      return response.end(css);
    }
    if (pathname.startsWith("/sdr/admin-api")) return adminApi(request, response);
    if (pathname.startsWith("/sdr/")) return sdrApi(request, response);

    if (request.method === "GET" && pathname === "/") {
      const html = await readFile(join(here, "storefront.html"), "utf8");
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return response.end(html);
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  } catch (error) {
    const status = error.statusCode === 413 || error.statusCode === 415 ? error.statusCode : 500;
    sendJson(response, status, { error: status === 500 ? "Example server error" : error.message });
  }
});

server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
server.maxRequestsPerSocket = 1000;

let shutdownStarted = false;
function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`Received ${signal}; stopping SDR starter gracefully.`);
  const forceCloseTimer = setTimeout(() => {
    server.closeAllConnections?.();
  }, 10_000);
  forceCloseTimer.unref();
  server.close(error => {
    clearTimeout(forceCloseTimer);
    if (error) {
      console.error("SDR starter shutdown failed:", error);
      process.exitCode = 1;
    }
  });
  server.closeIdleConnections?.();
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

server.listen(port, () => {
  console.log(`SDR e-commerce starter listening on http://localhost:${port}`);
  console.log(`Private SDR data directory: ${dataDirectory}`);
});
