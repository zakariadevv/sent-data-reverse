import { timingSafeEqual } from "node:crypto";

const DEFAULT_BODY_LIMIT = 64 * 1024;

function send(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function isAuthorized(request, token) {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7), "utf8");
  const expected = Buffer.from(token, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function discardRequestBody(request) {
  for await (const _chunk of request) {
    // Drain bodies rejected before parsing so keep-alive connections remain reusable.
  }
}

async function methodNotAllowed(request, response, allow) {
  response.setHeader("allow", allow);
  await discardRequestBody(request);
  return send(response, 405, { error: "Method not allowed" });
}

async function readJson(request, maxBodyBytes) {
  const contentType = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(contentType)) {
    await discardRequestBody(request);
    const error = new Error("Content-Type must be application/json.");
    error.statusCode = 415;
    throw error;
  }
  const chunks = [];
  let receivedBytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    receivedBytes += chunk.length;
    if (receivedBytes > maxBodyBytes) {
      tooLarge = true;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    const error = new Error("Request body is too large.");
    error.statusCode = 413;
    throw error;
  }
  try {
    const bytes = Buffer.concat(chunks, receivedBytes);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(body);
  } catch {
    const error = new Error("Request body must be valid UTF-8 JSON.");
    error.statusCode = 400;
    throw error;
  }
}

/**
 * Creates a Node.js HTTP request handler for the SDR registry.
 *
 * Public route: GET /sdr/public/values (only explicitly public keys; read-only).
 * Routes below require Authorization: Bearer <token>:
 * GET    /sdr/schema
 * GET    /sdr/values
 * GET    /sdr/values/:key
 * PUT    /sdr/values/:key   with JSON body { "value": ... }
 * DELETE /sdr/values/:key
 *
 * Mount behind HTTPS. Keep the token secret and use a distinct token per
 * deployment. This handler intentionally does not enable browser CORS.
 */
export function createSdrHandler({ sdr, token, maxBodyBytes = DEFAULT_BODY_LIMIT }) {
  if (!sdr || typeof sdr.getSchema !== "function" ||
      typeof sdr.values !== "function" || typeof sdr.value !== "function" ||
      typeof sdr.setValue !== "function" || typeof sdr.deleteOverride !== "function") {
    throw new TypeError("sdr must be a registry returned by createSdr().");
  }
  if (typeof token !== "string" || token.length < 32) {
    throw new TypeError("token must be a secret string of at least 32 characters.");
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new TypeError("maxBodyBytes must be a positive integer.");
  }

  return async function sdrHandler(request, response) {
    let publicPath;
    try { publicPath = new URL(request.url, "http://sdr.local").pathname; }
    catch { return send(response, 400, { error: "Invalid request URL" }); }
    if (publicPath === "/sdr/public/events") {
      if (request.method !== "GET") {
        return methodNotAllowed(request, response, "GET");
      }
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "connection": "keep-alive",
        "x-content-type-options": "nosniff"
      });
      response.flushHeaders?.();
      let closed = false;
      let initialized = false;
      let pendingChange = false;
      let updateQueue = Promise.resolve();
      let heartbeat;
      let unsubscribe;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        try {
          const result = unsubscribe?.();
          if (result && typeof result.then === "function") result.catch(() => {});
        } catch {
          // Teardown must not throw from an HTTP close/error event handler.
        }
      };
      const writeChunk = async (chunk) => {
        if (closed || response.destroyed) return;
        if (response.write(chunk)) return;
        await new Promise((resolve, reject) => {
          const finish = () => {
            response.off("drain", onDrain);
            response.off("close", onClose);
            response.off("error", onError);
          };
          const onDrain = () => { finish(); resolve(); };
          const onClose = () => { finish(); resolve(); };
          const onError = (error) => { finish(); reject(error); };
          response.once("drain", onDrain);
          response.once("close", onClose);
          response.once("error", onError);
          if (response.destroyed) onClose();
        });
      };
      const publish = async () => {
        if (closed) return;
        const values = await sdr.publicValues();
        await writeChunk(`event: update\ndata: ${JSON.stringify({ values })}\n\n`);
      };
      try {
        unsubscribe = sdr.subscribe(() => {
          if (!initialized) {
            pendingChange = true;
            return;
          }
          updateQueue = updateQueue.then(publish).catch(() => {
            cleanup();
            if (!response.destroyed) response.end();
          });
        });
      } catch {
        response.end();
        cleanup();
        return;
      }
      heartbeat = setInterval(() => {
        updateQueue = updateQueue.then(() => writeChunk(": keep-alive\n\n")).catch(() => {
          cleanup();
          if (!response.destroyed) response.end();
        });
      }, 25_000);
      response.on("close", cleanup);
      try {
        await publish();
        initialized = true;
        if (pendingChange) updateQueue = updateQueue.then(publish).catch(() => { cleanup(); if (!response.destroyed) response.end(); });
      } catch {
        response.end();
        cleanup();
      }
      return;
    }
    if (publicPath === "/sdr/public/values") {
      if (request.method !== "GET") {
        return methodNotAllowed(request, response, "GET");
      }
      return send(response, 200, { values: await sdr.publicValues() }, {
        "cache-control": "public, max-age=0, must-revalidate"
      });
    }

    if (!isAuthorized(request, token)) {
      response.setHeader("www-authenticate", "Bearer");
      await discardRequestBody(request);
      return send(response, 401, { error: "Unauthorized" });
    }

    let pathname;
    try {
      pathname = new URL(request.url, "http://sdr.local").pathname;
    } catch {
      return send(response, 400, { error: "Invalid request URL" });
    }

    if (pathname === "/sdr/schema" && request.method === "GET") {
      return send(response, 200, { schema: sdr.getSchema() });
    }
    if (pathname === "/sdr/values" && request.method === "GET") {
      return send(response, 200, { values: await sdr.values() });
    }
    if (pathname === "/sdr/stored-values" && request.method === "GET") {
      const stored = {};
      for (const key of Object.keys(sdr.getSchema())) {
        const value = await sdr.getStoredValue(key);
        stored[key] = value === undefined ? { exists: false } : { exists: true, value };
      }
      return send(response, 200, { values: stored });
    }

    const match = pathname.match(/^\/sdr\/values\/([^/]+)$/);
    if (!match) {
      await discardRequestBody(request);
      return send(response, 404, { error: "Not found" });
    }

    let key;
    try {
      key = decodeURIComponent(match[1]);
    } catch {
      return send(response, 400, { error: "Invalid key encoding" });
    }

    try {
      if (request.method === "GET") {
        return send(response, 200, { key, value: await sdr.value(key) });
      }
      if (request.method === "PUT") {
        const body = await readJson(request, maxBodyBytes);
        if (!body || typeof body !== "object" ||
            Array.isArray(body) || !Object.hasOwn(body, "value")) {
          return send(response, 400, { error: 'JSON body must contain a "value" property.' });
        }
        const conditional = Object.hasOwn(body, "expectedStoredValueExists");
        if (conditional && typeof body.expectedStoredValueExists !== "boolean") {
          return send(response, 400, { error: '"expectedStoredValueExists" must be a boolean.' });
        }
        if (conditional && body.expectedStoredValueExists && !Object.hasOwn(body, "expectedStoredValue")) {
          return send(response, 400, { error: 'Conditional updates must include "expectedStoredValue" when it exists.' });
        }
        const value = conditional
          ? await sdr.setValue(key, body.value, {
              expectedStoredValue: body.expectedStoredValueExists ? body.expectedStoredValue : undefined
            })
          : await sdr.setValue(key, body.value);
        return send(response, 200, { key, value });
      }
      if (request.method === "DELETE") {
        const hasBody = Number(request.headers["content-length"] || 0) > 0 || Boolean(request.headers["transfer-encoding"]);
        let options = {};
        if (hasBody) {
          const body = await readJson(request, maxBodyBytes);
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return send(response, 400, { error: "Reset body must be a JSON object." });
          }
          if (Object.hasOwn(body, "expectedStoredValueExists")) {
            if (typeof body.expectedStoredValueExists !== "boolean") {
              return send(response, 400, { error: '"expectedStoredValueExists" must be a boolean.' });
            }
            if (body.expectedStoredValueExists && !Object.hasOwn(body, "expectedStoredValue")) {
              return send(response, 400, { error: '"expectedStoredValue" is required when it exists.' });
            }
            options.expectedStoredValue = body.expectedStoredValueExists ? body.expectedStoredValue : undefined;
          }
        }
        const value = await sdr.deleteOverride(key, options);
        return send(response, 200, { key, value, reset: true });
      }
      return methodNotAllowed(request, response, "GET, PUT, DELETE");
    } catch (error) {
      if (error instanceof RangeError && error.message.startsWith("Unknown managed key:")) {
        return send(response, 404, { error: error.message });
      }
      if (error.statusCode === 400) return send(response, 400, { error: error.message });
      if (error.statusCode === 413) return send(response, 413, { error: error.message });
      if (error.statusCode === 415) return send(response, 415, { error: error.message });
      if (error.code === "SDR_CONFLICT") return send(response, 409, { error: error.message, code: error.code });
      if (error.message?.includes("does not support atomic compareAndSet") ||
          error.message?.includes("does not support atomic compareAndDelete")) {
        return send(response, 501, { error: error.message, code: "SDR_CONCURRENCY_UNSUPPORTED" });
      }
      if (error instanceof TypeError || error instanceof RangeError) {
        return send(response, 400, { error: error.message });
      }
      return send(response, 500, { error: "Internal SDR error" });
    }
  };
}
