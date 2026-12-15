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
      async compareAndSet(key, expectedValue, nextValue) {
        const exists = store.has(key);
        if (expectedValue === undefined ? exists : !exists ||
            JSON.stringify(store.get(key)) !== JSON.stringify(expectedValue)) return false;
        store.set(key, structuredClone(nextValue));
        return true;
      },
      async compareAndDelete(key, expectedValue) {
        const exists = store.has(key);
        if (expectedValue === undefined ? exists : !exists ||
            JSON.stringify(store.get(key)) !== JSON.stringify(expectedValue)) return false;
        store.delete(key);
        return true;
      },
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

test("subscription changes during delivery apply to the next event", async () => {
  const [createAdapter, subscribers] = sharedAdapters();
  const local = createSdr({ schema, adapter: createAdapter() });
  const remote = createSdr({ schema, adapter: createAdapter() });
  const events = [];
  let stopSecond;
  let added = false;

  local.subscribe((event) => {
    events.push("first:" + event.value);
    if (!added) {
      added = true;
      stopSecond();
      local.subscribe((next) => events.push("late:" + next.value));
    }
  });
  stopSecond = local.subscribe((event) => events.push("second:" + event.value));

  await remote.setValue("site.title", "first");
  assert.deepEqual(events, ["first:first", "second:first"]);

  await remote.setValue("site.title", "second");
  assert.deepEqual(events, ["first:first", "second:first", "first:second", "late:second"]);
  assert.equal(subscribers.size, 1);
});

test("remote events reach each local subscriber exactly once", async () => {
  const [createAdapter, subscribers] = sharedAdapters();
  const local = createSdr({ schema, adapter: createAdapter() });
  const remote = createSdr({ schema, adapter: createAdapter() });
  const firstEvents = [];
  const secondEvents = [];
  const stopFirst = local.subscribe((event) => firstEvents.push(event));
  const stopSecond = local.subscribe((event) => secondEvents.push(event));

  assert.equal(subscribers.size, 1);
  await remote.setValue("site.title", "One remote update");

  const expected = [{ key: "site.title", value: "One remote update" }];
  assert.deepEqual(firstEvents, expected);
  assert.deepEqual(secondEvents, expected);

  stopFirst();
  assert.equal(subscribers.size, 1);
  stopSecond();
  assert.equal(subscribers.size, 0);
  stopSecond();
  assert.equal(subscribers.size, 0);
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


test("shared adapter forwards atomic compare-and-set to its storage", async () => {
  const store = new Map([["site.title", "Before"]]);
  const published = [];
  const storage = {
    async get(key) { return store.get(key); },
    async set(key, value) { store.set(key, value); },
    async compareAndSet(key, expected, next) {
      if (store.get(key) !== expected) return false;
      store.set(key, next);
      return true;
    },
    async compareAndDelete(key, expected) {
      if (store.get(key) !== expected) return false;
      store.delete(key);
      return true;
    }
  };
  const transport = {
    async publish(event) { published.push(event); },
    subscribe() { return () => {}; }
  };
  const { createSharedAdapter } = await import("../src/shared-adapter.js");
  const adapter = createSharedAdapter({ storage, transport });

  assert.equal(await adapter.compareAndSet("site.title", "Before", "After"), true);
  assert.equal(await adapter.get("site.title"), "After");
  assert.equal(await adapter.compareAndSet("site.title", "Before", "Stale"), false);
  assert.equal(await adapter.compareAndDelete("site.title", "After"), true);
  assert.equal(await adapter.get("site.title"), undefined);
  assert.equal(await adapter.compareAndDelete("site.title", "After"), false);
  assert.equal(published.length, 0);
});

test("shared adapter omits compare-and-set when storage does not support it", async () => {
  const { createSharedAdapter } = await import("../src/shared-adapter.js");
  const adapter = createSharedAdapter({
    storage: { async get() {}, async set() {} },
    transport: { async publish() {}, subscribe() { return () => {}; } }
  });
  assert.equal("compareAndSet" in adapter, false);
  assert.equal("compareAndDelete" in adapter, false);
});
