import test from "node:test";
import assert from "node:assert/strict";
import { Agent, createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFileAdapter } from "../src/file-adapter.js";
import { createSdr } from "../src/index.js";
import { createSdrHandler } from "../src/http-handler.js";

const TOKEN = "test-token-with-at-least-thirty-two-characters";

async function withServer(run, options = {}) {
  const { sdr: suppliedSdr, configureResponse, ...handlerOptions } = options;
  const sdr = suppliedSdr ?? createSdr({
    schema: {
      "site.title": { type: "string", default: "Hello", maxLength: 20, public: true },
      "site.enabled": { type: "boolean", default: true },
      "site.links": { type: "array", default: [] },
      "site.settings": { type: "object", default: { theme: "light" } }
    },
    adapter: new MapAdapter()
  });
  const handler = createSdrHandler({ sdr, token: TOKEN, ...handlerOptions });
  const server = createServer((request, response) => {
    configureResponse?.(response);
    handler(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

class MapAdapter {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.has(key) ? structuredClone(this.store.get(key)) : undefined; }
  async set(key, value) { this.store.set(key, structuredClone(value)); }
  async compareAndSet(key, expected, next) {
    const exists = this.store.has(key);
    if (expected === undefined ? exists : !exists ||
        JSON.stringify(this.store.get(key)) !== JSON.stringify(expected)) return false;
    this.store.set(key, structuredClone(next));
    return true;
  }
  async delete(key) { this.store.delete(key); }
  async compareAndDelete(key, expected) {
    const exists = this.store.has(key);
    if (expected === undefined ? exists : !exists ||
        JSON.stringify(this.store.get(key)) !== JSON.stringify(expected)) return false;
    this.store.delete(key);
    return true;
  }
}

async function request(base, route, { method = "GET", token = TOKEN, body } = {}) {
  return fetch(base + route, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function requestWithAgent(agent, base, route, { method = "GET", token = TOKEN, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }
    const outgoing = httpRequest(new URL(route, base), { method, agent, headers }, (incoming) => {
      const chunks = [];
      const socketPort = incoming.socket.remotePort;
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => resolve({
        status: incoming.statusCode,
        socketPort,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

test("drains unsupported-method bodies and reuses the keep-alive connection", async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    await withServer(async (base) => {
      const rejected = await requestWithAgent(agent, base, "/sdr/values/site.title", {
        method: "PATCH",
        body: JSON.stringify({ value: "Must not be saved" })
      });
      assert.equal(rejected.status, 405);
      assert.match(rejected.body, /Method not allowed/);

      const following = await requestWithAgent(agent, base, "/sdr/values/site.title");
      assert.equal(following.status, 200);
      assert.equal(following.socketPort, rejected.socketPort);
      assert.equal(JSON.parse(following.body).value, "Hello");
    });
  } finally {
    agent.destroy();
  }
});

test("drains rejected unauthorized and unknown-route bodies before reusing keep-alive", async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    await withServer(async (base) => {
      const unauthorized = await requestWithAgent(agent, base, "/sdr/values/site.title", {
        method: "PUT",
        token: null,
        body: JSON.stringify({ value: "Must not be saved" })
      });
      assert.equal(unauthorized.status, 401);

      const unknown = await requestWithAgent(agent, base, "/sdr/not-a-route", {
        method: "POST",
        body: JSON.stringify({ ignored: true })
      });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.socketPort, unauthorized.socketPort);

      const following = await requestWithAgent(agent, base, "/sdr/values/site.title");
      assert.equal(following.status, 200);
      assert.equal(following.socketPort, unauthorized.socketPort);
      assert.equal(JSON.parse(following.body).value, "Hello");
    });
  } finally {
    agent.destroy();
  }
});

test("rejects unauthenticated and incorrect bearer tokens", async () => {
  await withServer(async (base) => {
    assert.equal((await request(base, "/sdr/values", { token: null })).status, 401);
    assert.equal((await request(base, "/sdr/values", { token: "incorrect-token" })).status, 401);
  });
});

test("reads schema and current values", async () => {
  await withServer(async (base) => {
    const schema = await request(base, "/sdr/schema");
    assert.equal(schema.status, 200);
    assert.equal((await schema.json()).schema["site.title"].default, "Hello");
    const values = await request(base, "/sdr/values");
    assert.deepEqual((await values.json()).values, {
      "site.title": "Hello",
      "site.enabled": true,
      "site.links": [],
      "site.settings": { theme: "light" }
    });
  });
});

test("updates a registered value and resets it to default", async () => {
  await withServer(async (base) => {
    const update = await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "Updated" } });
    assert.equal(update.status, 200);
    assert.equal((await update.json()).value, "Updated");
    const reset = await request(base, "/sdr/values/site.title", { method: "DELETE" });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).value, "Hello");
  });
});

test("conditional reset rejects stale stored values and restores defaults", async () => {
  await withServer(async (base) => {
    await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "Current" } });
    const stale = await request(base, "/sdr/values/site.title", {
      method: "DELETE", body: { expectedStoredValueExists: true, expectedStoredValue: "Older" }
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "SDR_CONFLICT");
    const current = await request(base, "/sdr/values/site.title", {
      method: "DELETE", body: { expectedStoredValueExists: true, expectedStoredValue: "Current" }
    });
    assert.equal(current.status, 200);
    assert.equal((await current.json()).value, "Hello");
  });
});

test("rejects unknown keys and invalid values without writing", async () => {
  await withServer(async (base) => {
    assert.equal((await request(base, "/sdr/values/not-registered", { method: "PUT", body: { value: "x" } })).status, 404);
    assert.equal((await request(base, "/sdr/values/site.enabled", { method: "PUT", body: { value: "yes" } })).status, 400);
    const current = await request(base, "/sdr/values/site.enabled");
    assert.equal((await current.json()).value, true);
  });
});

test("validates request JSON and body size", async () => {
  await withServer(async (base) => {
    const missing = await request(base, "/sdr/values/site.title", { method: "PUT", body: { other: 1 } });
    assert.equal(missing.status, 400);
    const malformed = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{bad"
    });
    assert.equal(malformed.status, 400);
  });
  await withServer(async (base) => {
    const large = await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "x".repeat(200) } });
    assert.equal(large.status, 413);
  }, { maxBodyBytes: 32 });
});


test("requires JSON content types for core updates and reset bodies", async () => {
  let writes = 0;
  const adapter = new MapAdapter();
  const originalSet = adapter.set.bind(adapter);
  adapter.set = async (...args) => {
    writes++;
    return originalSet(...args);
  };
  const sdr = createSdr({
    schema: { "site.title": { type: "string", default: "Hello", public: true } },
    adapter
  });
  await withServer(async (base) => {
    const update = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: JSON.stringify({ value: "Ignored" })
    });
    assert.equal(update.status, 415);
    assert.match((await update.json()).error, /Content-Type/);

    const reset = await fetch(base + "/sdr/values/site.title", {
      method: "DELETE",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: JSON.stringify({})
    });
    assert.equal(reset.status, 415);
    assert.equal(writes, 0);

    const following = await request(base, "/sdr/values/site.title");
    assert.equal(following.status, 200);
    assert.equal((await following.json()).value, "Hello");
  }, { sdr });
});

test("accepts standard and vendor JSON media types with parameters", async () => {
  await withServer(async (base) => {
    const standard = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "APPLICATION/JSON; charset=utf-8"
      },
      body: JSON.stringify({ value: "Standard JSON" })
    });
    assert.equal(standard.status, 200);
    assert.equal((await standard.json()).value, "Standard JSON");

    const vendor = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/vnd.sdr+json; charset=utf-8"
      },
      body: JSON.stringify({ value: "Vendor JSON" })
    });
    assert.equal(vendor.status, 200);
    assert.equal((await vendor.json()).value, "Vendor JSON");

    const invalid = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/jsonp"
      },
      body: JSON.stringify({ value: "Must not be saved" })
    });
    assert.equal(invalid.status, 415);
    assert.equal((await (await request(base, "/sdr/values/site.title")).json()).value, "Vendor JSON");
  });
});

test("enforces request body limits using UTF-8 byte length", async () => {
  const acceptedBody = JSON.stringify({ value: "é" });
  const limit = Buffer.byteLength(acceptedBody, "utf8");
  await withServer(async (base) => {
    const accepted = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json"
      },
      body: acceptedBody
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).value, "é");

    const oversizedBody = JSON.stringify({ value: "😀" });
    assert.ok(Buffer.byteLength(oversizedBody, "utf8") > limit);
    const oversized = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json"
      },
      body: oversizedBody
    });
    assert.equal(oversized.status, 413);
    assert.equal((await (await request(base, "/sdr/values/site.title")).json()).value, "é");
  }, { maxBodyBytes: limit });
});

test("rejects weak secrets and invalid body limits", () => {
  const sdr = createSdr({ schema: { x: { type: "string", default: "x" } }, adapter: new MapAdapter() });
  assert.throws(() => createSdrHandler({ sdr, token: "short" }), /at least 32/);
  assert.throws(() => createSdrHandler({ sdr, token: TOKEN, maxBodyBytes: 0 }), /positive integer/);
});


test("public values route is read-only and excludes private keys without admin auth", async () => {
  await withServer(async (base) => {
    const response = await request(base, "/sdr/public/values", { token: null });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).values, { "site.title": "Hello" });
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
    const write = await fetch(base + "/sdr/public/values", { method: "PUT" });
    assert.equal(write.status, 405);
  });
});


test("public SSE stream sends initial public snapshot and later public updates only", async () => {
  await withServer(async (base) => {
    const response = await fetch(base + "/sdr/public/events");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes('"site.title":"Hello"')) {
      const chunk = await reader.read();
      received += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(received.includes("event: update\ndata: "), "SSE event must contain separate event and data lines");
    assert.ok(received.includes("\n\n"), "SSE events must end with a blank line");
    assert.doesNotMatch(received, /site\.enabled|site\.settings/);
    await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "Changed live" } });
    while (!received.includes("Changed live")) {
      const chunk = await reader.read();
      received += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(received, /Changed live/);
    assert.ok(received.includes("\n\n"), "updated SSE event must end with a blank line");
    await reader.cancel();
  });
});

test("public SSE endpoint is read-only", async () => {
  await withServer(async (base) => {
    const response = await fetch(base + "/sdr/public/events", { method: "POST" });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET");
  });
});


test("exposes raw stored overrides with explicit existence metadata", async () => {
  await withServer(async (base) => {
    const before = await request(base, "/sdr/stored-values");
    assert.deepEqual((await before.json()).values, {
      "site.title": { exists: false },
      "site.enabled": { exists: false },
      "site.links": { exists: false },
      "site.settings": { exists: false }
    });
    await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "Stored" } });
    const after = await request(base, "/sdr/stored-values");
    assert.deepEqual((await after.json()).values["site.title"], { exists: true, value: "Stored" });
  });
});

test("conditional HTTP updates reject stale values with HTTP 409", async () => {
  await withServer(async (base) => {
    await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "First" } });
    const stale = await request(base, "/sdr/values/site.title", {
      method: "PUT",
      body: { value: "Stale write", expectedStoredValueExists: true, expectedStoredValue: "Hello" }
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "SDR_CONFLICT");
    assert.equal((await (await request(base, "/sdr/values/site.title")).json()).value, "First");
  });
});


async function withFileServer(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-http-file-"));
  const sdr = createSdr({
    schema: {
      "site.title": { type: "string", default: "Hello", maxLength: 20, public: true }
    },
    adapter: createFileAdapter({ directory })
  });
  const server = createServer(createSdrHandler({ sdr, token: TOKEN }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}

test("file storage supports conditional HTTP save and reset through the real adapter", async () => {
  await withFileServer(async (base) => {
    const initial = await request(base, "/sdr/stored-values");
    assert.deepEqual((await initial.json()).values["site.title"], { exists: false });

    const save = await request(base, "/sdr/values/site.title", {
      method: "PUT",
      body: { value: "Saved", expectedStoredValueExists: false }
    });
    assert.equal(save.status, 200);
    assert.equal((await save.json()).value, "Saved");

    const staleSave = await request(base, "/sdr/values/site.title", {
      method: "PUT",
      body: { value: "Stale", expectedStoredValueExists: false }
    });
    assert.equal(staleSave.status, 409);

    const reset = await request(base, "/sdr/values/site.title", {
      method: "DELETE",
      body: { expectedStoredValueExists: true, expectedStoredValue: "Saved" }
    });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).value, "Hello");

    const stored = await request(base, "/sdr/stored-values");
    assert.deepEqual((await stored.json()).values["site.title"], { exists: false });
  });
});

test("file storage returns HTTP conflict when concurrent conditional saves race", async () => {
  await withFileServer(async (base) => {
    await request(base, "/sdr/values/site.title", { method: "PUT", body: { value: "Original" } });
    const writes = await Promise.all([
      request(base, "/sdr/values/site.title", {
        method: "PUT",
        body: { value: "Editor A", expectedStoredValueExists: true, expectedStoredValue: "Original" }
      }),
      request(base, "/sdr/values/site.title", {
        method: "PUT",
        body: { value: "Editor B", expectedStoredValueExists: true, expectedStoredValue: "Original" }
      })
    ]);
    assert.deepEqual(writes.map((response) => response.status).sort(), [200, 409]);
    const final = await request(base, "/sdr/values/site.title");
    assert.ok(["Editor A", "Editor B"].includes((await final.json()).value));
  });
});


test("public SSE waits for backpressure and preserves changes during the initial write", async () => {
  let forcedBackpressure = false;
  await withServer(async (base) => {
    const response = await fetch(base + "/sdr/public/events");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const first = await reader.read();
    received += decoder.decode(first.value, { stream: true });
    assert.match(received, /event: update/);

    const update = await request(base, "/sdr/values/site.title", {
      method: "PUT", body: { value: "After backpressure" }
    });
    assert.equal(update.status, 200);

    while (!received.includes("After backpressure")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(received, /After backpressure/);
    await reader.cancel();
  }, {
    configureResponse(response) {
      const write = response.write.bind(response);
      response.write = (chunk, ...args) => {
        const result = write(chunk, ...args);
        if (!forcedBackpressure && String(chunk).startsWith("event: update")) {
          forcedBackpressure = true;
          setTimeout(() => response.emit("drain"), 100);
          return false;
        }
        return result;
      };
    }
  });
  assert.equal(forcedBackpressure, true);
});

test("public SSE ends cleanly when subscription setup throws", async () => {
  const registry = createSdr({
    schema: { "site.title": { type: "string", default: "Hello", public: true } },
    adapter: new MapAdapter()
  });
  const sdr = new Proxy(registry, {
    get(target, property, receiver) {
      if (property === "subscribe") return () => { throw new Error("subscription unavailable"); };
      return Reflect.get(target, property, receiver);
    }
  });
  await withServer(async (base) => {
    const response = await fetch(base + "/sdr/public/events");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }, { sdr });
});

test("public SSE releases its subscription when the client disconnects", async () => {
  let resolveUnsubscribe;
  const unsubscribed = new Promise((resolve) => { resolveUnsubscribe = resolve; });
  const registry = createSdr({
    schema: { "site.title": { type: "string", default: "Hello", public: true } },
    adapter: new MapAdapter()
  });
  const sdr = {
    ...registry,
    subscribe() {
      return () => resolveUnsubscribe();
    }
  };
  await withServer(async (base) => {
    const response = await fetch(base + "/sdr/public/events");
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel();
    await unsubscribed;
  }, { sdr });
});


test("public SSE contains synchronous and asynchronous unsubscribe failures", async () => {
  for (const unsubscribe of [
    () => { throw new Error("sync teardown failure"); },
    () => Promise.reject(new Error("async teardown failure"))
  ]) {
    const registry = createSdr({
      schema: { "site.title": { type: "string", default: "Hello", public: true } },
      adapter: new MapAdapter()
    });
    const sdr = {
      ...registry,
      subscribe() { return unsubscribe; }
    };
    await withServer(async (base) => {
      const response = await fetch(base + "/sdr/public/events");
      const reader = response.body.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      await reader.cancel();
      await new Promise((resolve) => setImmediate(resolve));
    }, { sdr });
  }
});


test("rejects malformed UTF-8 JSON without changing stored values", async () => {
  await withServer(async (base) => {
    const malformed = await fetch(base + "/sdr/values/site.title", {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: Buffer.from([0x7b, 0x22, 0x76, 0x61, 0x6c, 0x75, 0x65, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d])
    });
    assert.equal(malformed.status, 400);
    assert.match((await malformed.json()).error, /valid UTF-8 JSON/i);
    const current = await request(base, "/sdr/values/site.title");
    assert.equal((await current.json()).value, "Hello");
  });
});
