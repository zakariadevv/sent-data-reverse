const DEFAULT_BODY_LIMIT = 64 * 1024;

async function discardRequestBody(request) {
  for await (const _chunk of request) {
    // Drain without buffering bodies that this route will not process.
  }
}

function send(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'"
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request, limit) {
  const contentType = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(contentType)) {
    // Consume the request stream before replying so keep-alive connections remain reusable.
    await discardRequestBody(request);
    const error = new Error("Content-Type must be application/json.");
    error.statusCode = 415;
    throw error;
  }
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) {
      tooLarge = true;
      continue;
    }
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) {
    const error = new Error("Request body is too large.");
    error.statusCode = 413;
    throw error;
  }
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return JSON.parse(body);
  } catch {
    const error = new Error("Request body must be valid UTF-8 JSON.");
    error.statusCode = 400;
    throw error;
  }
}

/**
 * Creates an application-owned, authenticated HTTP bridge for an SDR admin client.
 * The authorize callback must validate the host application's real user session
 * and permissions. The SDR bearer token remains on the server.
 *
 * Routes:
 * GET    /sdr/admin-api/schema
 * GET    /sdr/admin-api/values
 * GET    /sdr/admin-api/values/:key
 * PUT    /sdr/admin-api/values/:key   { "value": ... }
 * DELETE /sdr/admin-api/values/:key
 */
export function createSdrAdminHandler({
  admin,
  authorize,
  basePath = "/sdr/admin-api",
  maxBodyBytes = DEFAULT_BODY_LIMIT
}) {
  for (const method of ["getSchema", "getValues", "getStoredValues", "getValue", "setValue", "resetValue"]) {
    if (typeof admin?.[method] !== "function") {
      throw new TypeError("admin must be an @sdr/admin client.");
    }
  }
  if (typeof authorize !== "function") {
    throw new TypeError("authorize must be an async function that checks the host application's session and permissions.");
  }
  if (typeof basePath !== "string" || !basePath.startsWith("/") || basePath.endsWith("/") || basePath.includes("?") || basePath.includes("#")) {
    throw new TypeError("basePath must be an absolute pathname without a trailing slash.");
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new TypeError("maxBodyBytes must be a positive safe integer.");
  }

  return async function sdrAdminHandler(request, response) {
    let pathname;
    try {
      pathname = new URL(request.url, "http://sdr.local").pathname;
    } catch {
      return send(response, 400, { error: "Invalid request URL" });
    }

    if (pathname !== basePath && !pathname.startsWith(basePath + "/")) {
      await discardRequestBody(request);
      return send(response, 404, { error: "Not found" });
    }

    try {
      const allowed = await authorize(request);
      if (allowed !== true) {
        await discardRequestBody(request);
        return send(response, 401, { error: "Unauthorized" });
      }
    } catch {
      await discardRequestBody(request);
      return send(response, 500, { error: "Authorization check failed" });
    }

    const route = pathname.slice(basePath.length) || "/";
    try {
      if (route === "/schema") {
        if (request.method !== "GET") {
          await discardRequestBody(request);
          response.setHeader("allow", "GET");
          return send(response, 405, { error: "Method not allowed" });
        }
        return send(response, 200, { schema: await admin.getSchema() });
      }
      if (route === "/values") {
        if (request.method !== "GET") {
          await discardRequestBody(request);
          response.setHeader("allow", "GET");
          return send(response, 405, { error: "Method not allowed" });
        }
        return send(response, 200, { values: await admin.getValues() });
      }
      if (route === "/stored-values") {
        if (request.method !== "GET") {
          await discardRequestBody(request);
          response.setHeader("allow", "GET");
          return send(response, 405, { error: "Method not allowed" });
        }
        return send(response, 200, { values: await admin.getStoredValues() });
      }

      const match = route.match(/^\/values\/([^/]+)$/);
      if (!match) {
        await discardRequestBody(request);
        return send(response, 404, { error: "Not found" });
      }

      let key;
      try {
        key = decodeURIComponent(match[1]);
      } catch {
        await discardRequestBody(request);
        return send(response, 400, { error: "Invalid key encoding" });
      }
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(key)) {
        await discardRequestBody(request);
        return send(response, 400, { error: "Invalid key" });
      }

      if (request.method === "GET") {
        return send(response, 200, { key, value: await admin.getValue(key) });
      }
      if (request.method === "PUT") {
        const body = await readJson(request, maxBodyBytes);
        if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "value")) {
          return send(response, 400, { error: 'JSON body must contain a "value" property.' });
        }
        const options = {};
        if (Object.hasOwn(body, "expectedStoredValueExists")) {
          if (typeof body.expectedStoredValueExists !== "boolean") {
            return send(response, 400, { error: '"expectedStoredValueExists" must be a boolean.' });
          }
          options.expectedStoredValueExists = body.expectedStoredValueExists;
          if (body.expectedStoredValueExists) {
            if (!Object.hasOwn(body, "expectedStoredValue")) {
              return send(response, 400, { error: 'Conditional updates must include "expectedStoredValue".' });
            }
            options.expectedStoredValue = body.expectedStoredValue;
          }
        }
        return send(response, 200, {
          key,
          value: await admin.setValue(key, body.value, options)
        });
      }
      if (request.method === "DELETE") {
        const hasBody = Number(request.headers["content-length"] || 0) > 0 || Boolean(request.headers["transfer-encoding"]);
        const options = {};
        if (hasBody) {
          const body = await readJson(request, maxBodyBytes);
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return send(response, 400, { error: "Reset body must be a JSON object." });
          }
          if (Object.hasOwn(body, "expectedStoredValueExists")) {
            if (typeof body.expectedStoredValueExists !== "boolean") {
              return send(response, 400, { error: '"expectedStoredValueExists" must be a boolean.' });
            }
            options.expectedStoredValueExists = body.expectedStoredValueExists;
            if (body.expectedStoredValueExists) {
              if (!Object.hasOwn(body, "expectedStoredValue")) {
                return send(response, 400, { error: '"expectedStoredValue" is required when it exists.' });
              }
              options.expectedStoredValue = body.expectedStoredValue;
            }
          }
        }
        return send(response, 200, { key, value: await admin.resetValue(key, options), reset: true });
      }
      await discardRequestBody(request);
      response.setHeader("allow", "GET, PUT, DELETE");
      return send(response, 405, { error: "Method not allowed" });
    } catch (error) {
      const status = error.status ?? error.statusCode;
      if (status === 400 || status === 404 || status === 409 || status === 413 || status === 415 || status === 501) {
        return send(response, status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      return send(response, 502, { error: "SDR admin request failed" });
    }
  };
}
