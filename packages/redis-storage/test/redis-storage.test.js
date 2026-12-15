import test from "node:test";
import assert from "node:assert/strict";
import { createRedisStorage } from "../src/index.js";

function createFakeRedis() {
  const values = new Map();
  return {
    values,
    async get(key) { return values.has(key) ? values.get(key) : null; },
    async set(key, value) { values.set(key, value); return "OK"; },
    async del(key) { return values.delete(key) ? 1 : 0; },
    async eval(script, { keys, arguments: args }) {
      const [key] = keys;
      const [expectedExists, expectedSerialized, nextSerialized] = args;
      const current = values.get(key);
      if (expectedExists === "0" ? current !== undefined : current !== expectedSerialized) return 0;
      if (script.includes('redis.call("DEL"')) {
        values.delete(key);
        return 1;
      }
      values.set(key, nextSerialized);
      return 1;
    }
  };
}

test("round-trips JSON values and returns undefined for missing keys", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  assert.equal(await storage.get("missing"), undefined);
  const value = { title: "Hello", count: 3, tags: ["a", "b"] };
  await storage.set("site.content", value);
  assert.deepEqual(await storage.get("site.content"), value);
});

test("uses a configurable prefix and safely encodes keys", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client, prefix: "app:v2:" });
  await storage.set("a/b space", "value");
  assert.equal(client.values.get("app:v2:a%2Fb%20space"), '"value"');
  assert.equal(await storage.get("a/b space"), "value");
});

test("deletes a stored value", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  await storage.set("key", 1);
  await storage.delete("key");
  assert.equal(await storage.get("key"), undefined);
});

test("reports malformed stored JSON with the key", async () => {
  const client = createFakeRedis();
  client.values.set("sdr:data:broken", "{");
  const storage = createRedisStorage({ client });
  await assert.rejects(storage.get("broken"), /broken.*valid JSON/);
});

test("rejects invalid clients, keys, and non-JSON values", async () => {
  assert.throws(() => createRedisStorage({ client: {} }), /client must implement/);
  const storage = createRedisStorage({ client: createFakeRedis() });
  await assert.rejects(storage.get(""), /non-empty string/);
  await assert.rejects(storage.set("x", undefined), /lossless JSON data/);
  await assert.rejects(storage.set("x", 1n), /lossless JSON data/);
});

test("compareAndSet atomically accepts the expected value and rejects stale values", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  assert.equal(await storage.compareAndSet("title", undefined, "First"), true);
  assert.equal(await storage.compareAndSet("title", undefined, "Stale"), false);
  assert.equal(await storage.compareAndSet("title", "First", "Second"), true);
  assert.equal(await storage.get("title"), "Second");
});

test("requires Redis eval support for atomic compareAndSet", async () => {
  const client = createFakeRedis();
  delete client.eval;
  const storage = createRedisStorage({ client });
  await assert.rejects(storage.compareAndSet("title", undefined, "First"), /eval/);
});


test("compareAndDelete atomically deletes only the expected value", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  assert.equal(await storage.compareAndDelete("missing", undefined), true);
  await storage.set("title", "Current");
  assert.equal(await storage.compareAndDelete("title", "Stale"), false);
  assert.equal(await storage.get("title"), "Current");
  assert.equal(await storage.compareAndDelete("title", "Current"), true);
  assert.equal(await storage.get("title"), undefined);
  await storage.set("title", "newer");
  assert.equal(await storage.compareAndDelete("title", undefined), false);
  assert.equal(await storage.get("title"), "newer");
});


test("rejects lossy JSON values consistently across writes and conditional operations", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  const circular = {};
  circular.self = circular;
  const sparse = new Array(2);
  sparse[1] = "present";
  const negativeArrayProperty = [1];
  negativeArrayProperty["-1"] = "extra";
  let getterCalls = 0;
  const accessor = {};
  Object.defineProperty(accessor, "secret", {
    enumerable: true,
    get() { getterCalls += 1; return "unsafe"; }
  });
  const invalid = [
    undefined, Number.NaN, Infinity, -0, 1n, () => true, new Date(), new Map(),
    circular, sparse, negativeArrayProperty, accessor, { nested: undefined }, [undefined]
  ];
  for (const value of invalid) {
    await assert.rejects(storage.set("invalid", value), /lossless JSON data/);
    await assert.rejects(storage.compareAndSet("invalid", undefined, value), /lossless JSON data/);
    if (value !== undefined) {
      await assert.rejects(storage.compareAndDelete("invalid", value), /lossless JSON data/);
    }
  }
  assert.equal(getterCalls, 0);
  assert.equal(await storage.get("invalid"), undefined);
});

test("does not invoke inherited toJSON hooks while serializing Redis values", async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({ client });
  const objectToJSON = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
  const arrayToJSON = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
  try {
    Object.defineProperty(Object.prototype, "toJSON", {
      configurable: true,
      value() { throw new Error("inherited toJSON must not execute"); }
    });
    Object.defineProperty(Array.prototype, "toJSON", {
      configurable: true,
      value() { throw new Error("inherited toJSON must not execute"); }
    });
    const value = { nested: ["safe", { count: 2 }] };
    await storage.set("safe", value);
    assert.deepEqual(await storage.get("safe"), value);
  } finally {
    if (objectToJSON) Object.defineProperty(Object.prototype, "toJSON", objectToJSON);
    else delete Object.prototype.toJSON;
    if (arrayToJSON) Object.defineProperty(Array.prototype, "toJSON", arrayToJSON);
    else delete Array.prototype.toJSON;
  }
});
