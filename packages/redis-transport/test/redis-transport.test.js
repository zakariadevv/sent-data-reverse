import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
  await new Promise((resolve) => setImmediate(resolve));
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

test("calls onReconnect after the subscriber becomes ready again", async () => {
  const redis = redisPair();
  const subscriber = new EventEmitter();
  Object.assign(subscriber, redis.subscriber, { isReady: false });
  let reconnects = 0;
  const transport = createRedisTransport({
    publisher: redis.publisher,
    subscriber,
    onReconnect: () => { reconnects += 1; }
  });
  const stop = transport.subscribe(() => {});

  subscriber.emit("ready"); // Initial connection.
  subscriber.emit("ready"); // Reconnection.
  assert.equal(reconnects, 1);

  stop();
  subscriber.emit("ready");
  assert.equal(reconnects, 1);
});

test("treats the next ready event as reconnect when created while connected", () => {
  const redis = redisPair();
  const subscriber = new EventEmitter();
  Object.assign(subscriber, redis.subscriber, { isReady: true });
  let reconnects = 0;
  const transport = createRedisTransport({
    publisher: redis.publisher,
    subscriber,
    onReconnect: () => { reconnects += 1; }
  });
  const stop = transport.subscribe(() => {});
  subscriber.emit("ready");
  assert.equal(reconnects, 1);
  stop();
});

test("reports rejected reconnect hooks through onError", async () => {
  const redis = redisPair();
  const subscriber = new EventEmitter();
  Object.assign(subscriber, redis.subscriber, { isReady: true });
  const errors = [];
  const transport = createRedisTransport({
    publisher: redis.publisher,
    subscriber,
    onReconnect: async () => { throw new Error("reload failed"); },
    onError: (error) => errors.push(error)
  });
  const stop = transport.subscribe(() => {});
  subscriber.emit("ready");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(errors[0]?.message, "reload failed");
  stop();
});

test("validates clients, channel, listener, and reconnect hook", () => {
  assert.throws(() => createRedisTransport({}), /publisher/);
  assert.throws(() => createRedisTransport({
    publisher: { publish() {} }, subscriber: { subscribe() {} }
  }), /subscriber/);
  const redis = redisPair();
  assert.throws(() => createRedisTransport({ ...redis, channel: "" }), /channel/);
  assert.throws(() => createRedisTransport({ ...redis, onReconnect: null }), /onReconnect/);
  const transport = createRedisTransport(redis);
  assert.throws(() => transport.subscribe(null), /listener/);
});


test("unsubscribe waits for a pending subscribe before removing its listener", async () => {
  const redis = redisPair();
  let finishSubscribe;
  const subscriber = {
    ...redis.subscriber,
    subscribe(channel, listener) {
      return new Promise((resolve) => {
        finishSubscribe = () => {
          redis.listeners.set(channel, new Set([listener]));
          resolve();
        };
      });
    }
  };
  const transport = createRedisTransport({ publisher: redis.publisher, subscriber });
  let calls = 0;
  const stop = transport.subscribe(() => { calls += 1; });
  stop();
  await Promise.resolve();
  finishSubscribe();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(redis.listeners.get("sdr:changes").size, 0);
  await transport.publish({ key: "site.title", value: "late" });
  assert.equal(calls, 0);
});

test("reports synchronous subscribe failures without leaving ready listeners", async () => {
  const redis = redisPair();
  const subscriber = new EventEmitter();
  subscriber.subscribe = () => { throw new Error("subscribe failed"); };
  subscriber.unsubscribe = async () => {};
  const errors = [];
  const transport = createRedisTransport({
    publisher: redis.publisher,
    subscriber,
    onError: (error) => errors.push(error)
  });
  const stop = transport.subscribe(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors[0]?.message, "subscribe failed");
  stop();
  assert.equal(subscriber.listenerCount("ready"), 0);
});


test("publishes only lossless JSON events without invoking toJSON hooks", async () => {
  const published = [];
  const redis = redisPair();
  const transport = createRedisTransport({
    publisher: { async publish(channel, message) { published.push({ channel, message }); } },
    subscriber: redis.subscriber
  });
  const inherited = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
  try {
    Object.defineProperty(Object.prototype, "toJSON", {
      configurable: true,
      value() { throw new Error("toJSON must not run"); }
    });
    const event = { key: "site.title", value: "Safe", nested: [1, true] };
    await transport.publish(event);
    assert.deepEqual(JSON.parse(published[0].message), event);
  } finally {
    if (inherited) Object.defineProperty(Object.prototype, "toJSON", inherited);
    else delete Object.prototype.toJSON;
  }
  const circular = {};
  circular.self = circular;
  for (const event of [undefined, [], circular, { value: undefined }, { value: -0 }, new Date()]) {
    await assert.rejects(transport.publish(event), /lossless JSON objects|event must be an object/);
  }
  assert.equal(published.length, 1);
});
