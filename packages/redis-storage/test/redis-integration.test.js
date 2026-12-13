import test from "node:test";
import assert from "node:assert/strict";
import { createSdr } from "../../core/src/index.js";
import { createSharedAdapter } from "../../core/src/shared-adapter.js";
import { createRedisStorage } from "../src/index.js";
import { createRedisTransport } from "../../redis-transport/src/index.js";

function createRedisHarness() {
  const values = new Map();
  const channels = new Map();

  function createClient() {
    return {
      async get(key) {
        return values.has(key) ? values.get(key) : null;
      },
      async set(key, value) {
        values.set(key, value);
        return "OK";
      },
      async del(key) {
        return values.delete(key) ? 1 : 0;
      },
      async publish(channel, message) {
        for (const handler of channels.get(channel) ?? []) handler(message);
        return channels.get(channel)?.size ?? 0;
      },
      async subscribe(channel, handler) {
        if (!channels.has(channel)) channels.set(channel, new Set());
        channels.get(channel).add(handler);
      },
      async unsubscribe(channel, handler) {
        channels.get(channel)?.delete(handler);
      }
    };
  }

  return { createClient, values, channels };
}

const schema = {
  "store.title": { type: "string", default: "Default title", public: true },
  "store.enabled": { type: "boolean", default: true }
};

function createInstance(client) {
  const storage = createRedisStorage({ client, prefix: "integration:sdr:" });
  const transport = createRedisTransport({
    publisher: client,
    subscriber: client,
    channel: "integration:sdr:events"
  });
  return createSdr({
    schema,
    adapter: createSharedAdapter({ storage, transport })
  });
}

test("two SDR instances share Redis values and receive change notifications", async () => {
  const redis = createRedisHarness();
  const first = createInstance(redis.createClient());
  const second = createInstance(redis.createClient());
  const received = [];
  const unsubscribe = second.subscribe((event) => received.push(event));

  await first.setValue("store.title", "Updated from instance one");

  assert.equal(await first.value("store.title"), "Updated from instance one");
  assert.equal(await second.value("store.title"), "Updated from instance one");
  assert.deepEqual(received, [
    { key: "store.title", value: "Updated from instance one" }
  ]);

  unsubscribe();
});

test("reset on one instance restores the shared default for the other", async () => {
  const redis = createRedisHarness();
  const first = createInstance(redis.createClient());
  const second = createInstance(redis.createClient());
  const received = [];
  second.subscribe((event) => received.push(event));

  await first.setValue("store.enabled", false);
  await first.deleteOverride("store.enabled");

  assert.equal(await second.value("store.enabled"), true);
  assert.deepEqual(received, [
    { key: "store.enabled", value: false },
    { key: "store.enabled", value: true, reset: true }
  ]);
});

test("Redis-backed shared adapter keeps private values out of public snapshots", async () => {
  const redis = createRedisHarness();
  const sdr = createInstance(redis.createClient());
  await sdr.setValue("store.title", "Public title");
  await sdr.setValue("store.enabled", false);

  assert.deepEqual(await sdr.publicValues(), {
    "store.title": "Public title"
  });
});
