import test from "node:test";
import assert from "node:assert/strict";
import { createSdr } from "../src/index.js";

function memoryAdapter() {
  const store = new Map();
  return {
    async get(key) { return store.has(key) ? structuredClone(store.get(key)) : undefined; },
    async set(key, value) { store.set(key, structuredClone(value)); },
    async delete(key) { store.delete(key); }
  };
}

const schema = {
  "site.title": { type: "string", default: "Hello", maxLength: 40 },
  "site.enabled": { type: "boolean", default: true },
  "site.count": { type: "number", default: 2 },
  "site.links": { type: "array", default: [] },
  "site.settings": { type: "object", default: { theme: "light" } }
};

test("returns defaults and persists validated overrides", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  assert.equal(await sdr.value("site.title"), "Hello");
  await sdr.setValue("site.title", "Welcome");
  assert.equal(await sdr.value("site.title"), "Welcome");
});

test("rejects unknown keys and mismatched values", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await assert.rejects(sdr.setValue("not.registered", "x"), /Unknown managed key/);
  await assert.rejects(sdr.setValue("site.enabled", "yes"), /must be of type/);
  await assert.rejects(sdr.setValue("site.title", "x".repeat(41)), /maxLength/);
});

test("resets an override to the registered default", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await sdr.setValue("site.title", "Changed");
  assert.equal(await sdr.deleteOverride("site.title"), "Hello");
  assert.equal(await sdr.value("site.title"), "Hello");
});

test("notifies subscribers after successful writes", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  const events = [];
  const unsubscribe = sdr.subscribe((event) => events.push(event));
  await sdr.setValue("site.count", 3);
  unsubscribe();
  assert.deepEqual(events, [{ key: "site.count", value: 3 }]);
});

test("does not expose custom validator functions in schema metadata", () => {
  const sdr = createSdr({
    schema: { "site.name": { type: "string", default: "A", validate: () => true } },
    adapter: memoryAdapter()
  });
  assert.equal("validate" in sdr.getSchema()["site.name"], false);
});

test("publicValues includes only keys explicitly marked public", async () => {
  const sdr = createSdr({
    schema: {
      "site.title": { type: "string", default: "Public", public: true },
      "admin.email": { type: "string", default: "private@example.test" }
    },
    adapter: memoryAdapter()
  });
  await sdr.setValue("site.title", "Updated public");
  await sdr.setValue("admin.email", "secret@example.test");
  assert.deepEqual(await sdr.publicValues(), { "site.title": "Updated public" });
});

test("rejects non-boolean public visibility declarations", () => {
  assert.throws(() => createSdr({
    schema: { "site.title": { type: "string", default: "A", public: "yes" } },
    adapter: memoryAdapter()
  }), /public.*boolean/);
});

test("supports atomic conditional writes and rejects stale stored values", async () => {
  const adapter = memoryAdapter();
  adapter.compareAndSet = async (key, expected, next) => {
    const current = await adapter.get(key);
    if (!Object.is(current, expected)) return false;
    await adapter.set(key, next);
    return true;
  };
  const sdr = createSdr({ schema, adapter });

  assert.equal(await sdr.getStoredValue("site.title"), undefined);
  await sdr.setValue("site.title", "First", { expectedStoredValue: undefined });
  assert.equal(await sdr.getStoredValue("site.title"), "First");

  await assert.rejects(
    sdr.setValue("site.title", "Stale write", { expectedStoredValue: undefined }),
    (error) => error.code === "SDR_CONFLICT"
  );
  assert.equal(await sdr.value("site.title"), "First");
});

test("requires an atomic adapter for conditional writes", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await assert.rejects(
    sdr.setValue("site.title", "Conditional", { expectedStoredValue: undefined }),
    /does not support atomic compareAndSet/
  );
});


test("accepts only plain JSON-like objects for object values and defaults", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await sdr.setValue("site.settings", { theme: "dark" });
  assert.deepEqual(await sdr.value("site.settings"), { theme: "dark" });
  for (const value of [null, [], new Date(), new Map(), new Set(), new (class Settings {})()]) {
    await assert.rejects(sdr.setValue("site.settings", value), /must be of type "object"/);
  }
  for (const value of [null, [], new Date(), new Map(), new Set(), new (class Settings {})()]) {
    assert.throws(() => createSdr({
      schema: { "site.settings": { type: "object", default: value } },
      adapter: memoryAdapter()
    }), /Default.*plain object/);
  }
});


test("rejects invalid persisted values instead of exposing them", async () => {
  const stored = new Map([
    ["site.settings", new Date("2026-01-01T00:00:00.000Z")],
    ["site.title", 42]
  ]);
  const adapter = {
    async get(key) { return stored.get(key); },
    async set(key, value) { stored.set(key, structuredClone(value)); },
    async delete(key) { stored.delete(key); }
  };
  const publicSchema = {
    ...schema,
    "site.settings": { ...schema["site.settings"], public: true }
  };
  const sdr = createSdr({ schema: publicSchema, adapter });

  await assert.rejects(sdr.value("site.settings"), /must be of type "object"/);
  await assert.rejects(sdr.value("site.title"), /must be of type "string"/);
  await assert.rejects(sdr.values(), /must be of type/);
  await assert.rejects(sdr.publicValues(), /must be of type/);
});


test("accepts only recursively JSON-safe object values", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await sdr.setValue("site.settings", {
    theme: "dark",
    nested: { enabled: true, values: [1, null, "ok"] }
  });
  assert.deepEqual(await sdr.value("site.settings"), {
    theme: "dark",
    nested: { enabled: true, values: [1, null, "ok"] }
  });

  const circular = {};
  circular.self = circular;
  const invalid = [
    { nested: new Date() },
    { nested: new Map() },
    { nested: Number.NaN },
    { nested: Infinity },
    { nested: 1n },
    { nested: undefined },
    { nested: () => true },
    circular
  ];
  for (const value of invalid) {
    await assert.rejects(sdr.setValue("site.settings", value), /must be of type "object"/);
  }
});


test("rejects object accessors and properties that JSON serialization would omit", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  let getterCalls = 0;
  const accessor = {};
  Object.defineProperty(accessor, "secret", {
    enumerable: true,
    get() { getterCalls += 1; return "exposed"; }
  });
  const hidden = {};
  Object.defineProperty(hidden, "secret", { value: "hidden", enumerable: false });
  const symbolKey = { [Symbol("private")]: "value" };
  const arrayWithExtraProperty = [1, 2];
  arrayWithExtraProperty.label = "not JSON data";
  const arrayWithAccessor = [1];
  Object.defineProperty(arrayWithAccessor, "0", {
    enumerable: true,
    get() { getterCalls += 1; return 1; }
  });

  for (const value of [accessor, hidden, symbolKey, arrayWithExtraProperty, arrayWithAccessor]) {
    await assert.rejects(
      sdr.setValue("site.settings", value),
      /must be of type "object"/
    );
  }
  assert.equal(getterCalls, 0);
});


test("rejects sparse arrays nested inside object values", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  const sparse = new Array(2);
  sparse[1] = "present";
  await assert.rejects(
    sdr.setValue("site.settings", { items: sparse }),
    /must be of type "object"/
  );
  await sdr.setValue("site.settings", { items: ["first", "second"] });
  assert.deepEqual(await sdr.value("site.settings"), { items: ["first", "second"] });
});

test("rejects object proxies whose reflection traps throw", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  const hostile = new Proxy({}, {
    ownKeys() { throw new Error("reflection trap"); }
  });
  await assert.rejects(
    sdr.setValue("site.settings", hostile),
    /must be of type "object"/
  );
});


test("accepts only recursively JSON-safe array values and defaults", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  const valid = [1, null, "ok", true, { nested: ["safe"] }];
  await sdr.setValue("site.links", valid);
  assert.deepEqual(await sdr.value("site.links"), valid);

  const sparse = new Array(2);
  sparse[1] = "present";
  const circular = [];
  circular.push(circular);
  const accessor = [];
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    get() { throw new Error("must not execute"); }
  });
  const invalid = [
    [new Date()],
    [new Map()],
    [Number.NaN],
    [Infinity],
    [1n],
    [undefined],
    [() => true],
    sparse,
    circular,
    accessor
  ];
  for (const value of invalid) {
    await assert.rejects(sdr.setValue("site.links", value), /must be of type "array"/);
  }
  for (const value of invalid) {
    assert.throws(() => createSdr({
      schema: { "site.links": { type: "array", default: value } },
      adapter: memoryAdapter()
    }), /Default.*array/);
  }
});


test("rejects negative zero because JSON serialization changes its sign", async () => {
  const sdr = createSdr({ schema, adapter: memoryAdapter() });
  await assert.rejects(sdr.setValue("site.count", -0), /must be of type "number"/);
  assert.throws(() => createSdr({
    schema: { "site.count": { type: "number", default: -0 } },
    adapter: memoryAdapter()
  }), /Default.*number/);
});


test("rejects schema constraints that are unsupported or misconfigured", () => {
  for (const definition of [
    { type: "number", default: 1, maxLength: 10 },
    { type: "boolean", default: true, maxLength: 0 },
    { type: "string", default: "ok", validate: true },
    { type: "object", default: {}, validate: "yes" }
  ]) {
    assert.throws(() => createSdr({
      schema: { "site.value": definition },
      adapter: memoryAdapter()
    }), /maxLength.*only supported|validate.*must be a function/);
  }
});

test("accepts valid string maxLength and custom validator configuration", async () => {
  const sdr = createSdr({
    schema: {
      "site.label": {
        type: "string",
        default: "Ready",
        maxLength: 8,
        validate: (value) => value.startsWith("R") || "Value must start with R."
      }
    },
    adapter: memoryAdapter()
  });
  await sdr.setValue("site.label", "Running");
  await assert.rejects(sdr.setValue("site.label", "Stopped"), /must start with R/);
});


test("validates custom constraints against defaults during registry creation", () => {
  assert.throws(() => createSdr({
    schema: {
      "site.title": {
        type: "string",
        default: "invalid",
        validate: (value) => value.startsWith("valid") || "Default title must start with valid."
      }
    },
    adapter: memoryAdapter()
  }), /Default title must start with valid/);

  assert.throws(() => createSdr({
    schema: {
      "site.enabled": {
        type: "boolean",
        default: false,
        validate: () => false
      }
    },
    adapter: memoryAdapter()
  }), /Default for "site.enabled" failed validation/);
});

test("snapshots schema definitions against caller mutation", async () => {
  const definition = {
    type: "string",
    default: "Original",
    public: true,
    maxLength: 20
  };
  const settingsDefault = { theme: "light", nested: { compact: false } };
  const schemaInput = {
    "site.title": definition,
    "site.settings": { type: "object", default: settingsDefault }
  };
  const sdr = createSdr({ schema: schemaInput, adapter: memoryAdapter() });

  definition.default = "Changed";
  definition.public = false;
  definition.maxLength = 1;
  definition.type = "boolean";
  schemaInput["site.title"] = { type: "string", default: "Replaced" };
  settingsDefault.nested.compact = true;
  settingsDefault.theme = "dark";

  assert.equal(await sdr.value("site.title"), "Original");
  assert.deepEqual(await sdr.value("site.settings"), {
    theme: "light",
    nested: { compact: false }
  });
  assert.deepEqual(await sdr.publicValues(), { "site.title": "Original" });
  assert.equal(sdr.getSchema()["site.title"].maxLength, 20);
});

test("validates schema editor metadata before exposing it to admin clients", () => {
  const sdr = createSdr({
    schema: {
      "content.description": {
        type: "string",
        editor: "textarea",
        rows: 8,
        maxLength: 500,
        default: "Description"
      },
      "catalog.items": {
        type: "array",
        editor: "products",
        default: []
      }
    },
    adapter: memoryAdapter()
  });
  assert.equal(sdr.getSchema()["content.description"].editor, "textarea");
  assert.equal(sdr.getSchema()["content.description"].rows, 8);
  assert.equal(sdr.getSchema()["catalog.items"].editor, "products");
});

test("rejects unsupported editor and textarea row metadata", () => {
  const invalid = [
    { type: "string", editor: "products", default: "Text" },
    { type: "array", editor: "textarea", default: [] },
    { type: "string", editor: "unknown", default: "Text" },
    { type: "string", rows: 4, default: "Text" },
    { type: "string", editor: "textarea", rows: 1, default: "Text" },
    { type: "string", editor: "textarea", rows: 21, default: "Text" },
    { type: "string", editor: "textarea", rows: 2.5, default: "Text" }
  ];
  for (const definition of invalid) {
    assert.throws(
      () => createSdr({ schema: { "content.value": definition }, adapter: memoryAdapter() }),
      /editor|rows/
    );
  }
});
