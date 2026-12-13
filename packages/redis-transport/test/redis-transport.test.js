import test from "node:test";
import assert from "node:assert/strict";
import { createRedisTransport } from "../src/index.js";

function redisPair() {
  const listeners = new Map();
  const publisher = {
    async publish(channel, message) {
      for (const listener of listeners.get(channel) ?? []) listener(message);
      return listeners.get(channel)?.size ?? 0;
    }
  };
  const subscriber = {
    async subscribe(channel, listener) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(listener);
    },
    async unsubscribe(channel, listener) {
      listeners.get(channel)?.delete(listener);
    }
  };
  return { publisher, subscriber, listeners };
}

test("Redis transport publishes JSON events and receives them", async () => {
  const redis = redisPair();
  const transport = createRedisTransport(redis);
  const received = [];
  const stop = transport.subscribe((event) => received.push(event));
  await Promise.resolve();
  const event = { key: "site.title", value: "Updated", source: "instance-a" };

  await transport.publish(event);

  assert.deepEqual(received, [event]);
  stop();
  assert.equal(redis.listeners.get("sdr:changes").size, 0);
});

test("Redis transport supports a custom channel and reports malformed JSON", async () => {
  const redis = redisPair();
  const errors = [];
  const transport = createRedisTransport({ ...redis, channel: "custom:sdr", onError: (error) => errors.push(error) });
  const received = [];
  const stop = transport.subscribe((event) => received.push(event));
  await Promise.resolve();

  for (const listener of redis.listeners.get("custom:sdr")) listener("{not-json");
  for (const listener of redis.listeners.get("custom:sdr")) listener("[]");

  assert.equal(errors.length, 1);
  assert.deepEqual(received, []);
  stop();
});

test("Redis transport validates clients, channel, and listener", () => {
  assert.throws(() => createRedisTransport({}), /publisher/);
  assert.throws(() => createRedisTransport({
    publisher: { publish() {} }, subscriber: { subscribe() {} }
  }), /subscriber/);
  const redis = redisPair();
  assert.throws(() => createRedisTransport({ ...redis, channel: "" }), /channel/);
  const transport = createRedisTransport(redis);
  assert.throws(() => transport.subscribe(null), /listener/);
});
