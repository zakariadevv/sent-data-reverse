import test from "node:test";
import assert from "node:assert/strict";
import { createSdr } from "../src/index.js";
import { createSharedAdapter } from "../src/shared-adapter.js";

function memoryStorage(store) {
  return {
    async get(key) { return store.has(key) ? structuredClone(store.get(key)) : undefined; },
    async set(key, value) { store.set(key, structuredClone(value)); },
    async delete(key) { store.delete(key); }
  };
}

function memoryTransportHub() {
  const listeners = new Set();
  return {
    createTransport() {
      return {
        async publish(event) {
          for (const listener of listeners) listener(structuredClone(event));
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }
      };
    }
  };
}

const schema = {
  "content.heading": { type: "string", default: "Welcome", public: true }
};

test("shared adapter composes any storage and pub/sub transport", async () => {
  const store = new Map();
  const hub = memoryTransportHub();
  const first = createSdr({
    schema,
    adapter: createSharedAdapter({ storage: memoryStorage(store), transport: hub.createTransport() })
  });
  const second = createSdr({
    schema,
    adapter: createSharedAdapter({ storage: memoryStorage(store), transport: hub.createTransport() })
  });
  const received = [];
  const stop = second.subscribe((event) => received.push(event));

  await first.setValue("content.heading", "Updated remotely");

  assert.equal(await second.value("content.heading"), "Updated remotely");
  assert.deepEqual(received, [{ key: "content.heading", value: "Updated remotely" }]);
  stop();
});

test("shared adapter preserves storage without optional delete", async () => {
  const storage = {
    async get() { return undefined; },
    async set() {}
  };
  const adapter = createSharedAdapter({
    storage,
    transport: { async publish() {}, subscribe() { return () => {}; } }
  });
  assert.equal("delete" in adapter, false);
});

test("shared adapter validates its dependencies", () => {
  assert.throws(() => createSharedAdapter({ storage: {}, transport: {} }), /storage/);
  assert.throws(() => createSharedAdapter({
    storage: { get() {}, set() {} }, transport: {}
  }), /transport/);
});
