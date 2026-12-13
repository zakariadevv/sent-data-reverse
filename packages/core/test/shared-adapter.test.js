import test from "node:test";
import assert from "node:assert/strict";
import { createSdr } from "../src/index.js";

function sharedAdapters() {
  const store = new Map();
  const subscribers = new Set();
  function createAdapter() {
    return {
      async get(key) { return store.has(key) ? structuredClone(store.get(key)) : undefined; },
      async set(key, value) { store.set(key, structuredClone(value)); },
      async delete(key) { store.delete(key); },
      subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      async publish(event) {
        for (const listener of subscribers) listener(structuredClone(event));
      }
    };
  }
  return [createAdapter, subscribers];
}

const schema = {
  "site.title": { type: "string", default: "Default", public: true },
  "site.enabled": { type: "boolean", default: true }
};

test("shared adapter propagates writes between registry instances once", async () => {
  const [createAdapter] = sharedAdapters();
  const first = createSdr({ schema, adapter: createAdapter() });
  const second = createSdr({ schema, adapter: createAdapter() });
  const firstEvents = [];
  const secondEvents = [];
  const stopFirst = first.subscribe((event) => firstEvents.push(event));
  const stopSecond = second.subscribe((event) => secondEvents.push(event));

  await first.setValue("site.title", "Shared title");

  assert.deepEqual(firstEvents, [{ key: "site.title", value: "Shared title" }]);
  assert.deepEqual(secondEvents, [{ key: "site.title", value: "Shared title" }]);
  assert.equal(await second.value("site.title"), "Shared title");

  stopFirst();
  stopSecond();
});

test("shared adapter propagates resets and supports unsubscribe", async () => {
  const [createAdapter] = sharedAdapters();
  const first = createSdr({ schema, adapter: createAdapter() });
  const second = createSdr({ schema, adapter: createAdapter() });
  const events = [];
  const stop = second.subscribe((event) => events.push(event));

  await first.setValue("site.enabled", false);
  await first.deleteOverride("site.enabled");
  stop();
  await first.setValue("site.enabled", false);

  assert.deepEqual(events, [
    { key: "site.enabled", value: false },
    { key: "site.enabled", value: true, reset: true }
  ]);
});

test("ignores malformed or schema-incompatible remote events", async () => {
  const [createAdapter, subscribers] = sharedAdapters();
  const sdr = createSdr({ schema, adapter: createAdapter() });
  const events = [];
  sdr.subscribe((event) => events.push(event));

  for (const listener of subscribers) {
    listener({ key: "site.enabled", value: "not-boolean", source: "remote" });
    listener({ key: "unknown.key", value: true, source: "remote" });
  }

  assert.deepEqual(events, []);
});
