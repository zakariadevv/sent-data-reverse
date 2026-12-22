import test from "node:test";
import assert from "node:assert/strict";
import { createSdr } from "@sdr/core";
import { createStoreBackup, serializeStoreBackup, restoreStoreBackup } from "../backup.js";

const schema = {
  "store.name": { type: "string", default: "Demo", maxLength: 30 },
  "store.currency": {
    type: "string",
    default: "USD",
    validate: value => /^[A-Z]{3}$/.test(value) || "Invalid currency."
  }
};

function makeSdr(initial = {}) {
  const values = new Map(Object.entries(initial));
  return createSdr({
    schema,
    adapter: {
      async get(key) { return values.get(key); },
      async set(key, value) { values.set(key, structuredClone(value)); }
    }
  });
}

test("creates a versioned backup containing all managed values", async () => {
  const sdr = makeSdr({ "store.name": "North Shop" });
  const backup = await createStoreBackup({ sdr, now: () => new Date("2026-12-14T12:00:00.000Z") });
  assert.deepEqual(backup, {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "North Shop", "store.currency": "USD" }
  });
});

test("restores compatible backups after validating all values", async () => {
  const sdr = makeSdr({ "store.name": "Before", "store.currency": "USD" });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Restored", "store.currency": "MAD" }
  };
  const result = await restoreStoreBackup({ sdr, schema, backup });
  assert.deepEqual(result, { restoredKeys: ["store.currency", "store.name"] });
  assert.deepEqual(await sdr.values(), backup.values);
});

test("rejects malformed, mismatched, and schema-invalid backups without changing data", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const base = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Unsafe", "store.currency": "USD" }
  };
  for (const backup of [
    { ...base, version: 2 },
    { ...base, unexpected: "must not be ignored" },
    { ...base, values: { ...base.values, unknown: "value" } },
    { ...base, values: { ...base.values, "store.currency": "invalid" } },
    { ...base, createdAt: "not-a-date" }
  ]) {
    await assert.rejects(restoreStoreBackup({ sdr, schema, backup }));
    assert.deepEqual(await sdr.values(), { "store.name": "Safe", "store.currency": "USD" });
  }
});

test("rolls back values already written when a later adapter write fails", async () => {
  const values = new Map([["store.name", "Original"], ["store.currency", "USD"]]);
  let fail = true;
  const sdr = createSdr({
    schema,
    adapter: {
      async get(key) { return values.get(key); },
      async set(key, value) {
        if (key === "store.name" && value === "New" && fail) {
          fail = false;
          throw new Error("simulated storage failure");
        }
        values.set(key, structuredClone(value));
      }
    }
  });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "New", "store.currency": "MAD" }
  };
  await assert.rejects(restoreStoreBackup({ sdr, schema, backup }), /simulated storage failure/);
  assert.deepEqual(await sdr.values(), { "store.name": "Original", "store.currency": "USD" });
});


test("rolls back the failing key when an adapter mutates before throwing", async () => {
  const values = new Map([["store.name", "Original"], ["store.currency", "USD"]]);
  let fail = true;
  const sdr = createSdr({
    schema,
    adapter: {
      async get(key) { return values.get(key); },
      async set(key, value) {
        values.set(key, structuredClone(value));
        if (key === "store.name" && value === "New" && fail) {
          fail = false;
          throw new Error("write committed before simulated failure");
        }
      }
    }
  });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "New", "store.currency": "MAD" }
  };

  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup }),
    /write committed before simulated failure/
  );
  assert.deepEqual(await sdr.values(), {
    "store.name": "Original",
    "store.currency": "USD"
  });
});


test("marks invalid backup data as a client error", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Bad", "store.currency": "invalid" }
  };
  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup }),
    error => error.statusCode === 400
  );
});

test("marks incomplete rollback as a server error", async () => {
  const values = new Map([["store.name", "Original"], ["store.currency", "USD"]]);
  const sdr = createSdr({
    schema,
    adapter: {
      async get(key) { return values.get(key); },
      async set(key, value) {
        if (key === "store.name" && value === "New") {
          values.set(key, value);
          throw new Error("write failed");
        }
        if (key === "store.name" && value === "Original") throw new Error("rollback failed");
        values.set(key, structuredClone(value));
      }
    }
  });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "New", "store.currency": "MAD" }
  };
  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup }),
    error => error.statusCode === 500 && error instanceof AggregateError
  );
});


test("normalizes immutable schema validator errors as safe client errors", async () => {
  const throwingSchema = {
    "store.name": {
      type: "string",
      default: "Demo",
      validate(value) {
        if (value === "Demo") return true;
        throw Object.freeze(new Error("Value rejected by custom validator."));
      }
    }
  };
  const sdr = createSdr({
    schema: throwingSchema,
    adapter: {
      async get() { return "Safe"; },
      async set() { throw new Error("must not write"); }
    }
  });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Unsafe" }
  };
  await assert.rejects(
    restoreStoreBackup({ sdr, schema: throwingSchema, backup }),
    error => error.statusCode === 400 &&
      error.message === "Value rejected by custom validator." &&
      error.cause instanceof Error
  );
});


test("serializes downloadable backups within the same byte limit used by restore", async () => {
  const sdr = makeSdr();
  const now = () => new Date("2026-12-14T12:00:00.000Z");
  const serialized = await serializeStoreBackup({ sdr, now, maxBytes: 4096 });
  assert.deepEqual(JSON.parse(serialized), await createStoreBackup({ sdr, now }));
  await assert.rejects(
    serializeStoreBackup({ sdr, maxBytes: 16 }),
    error => error.statusCode === 413 && /1 MiB download limit/.test(error.message)
  );
});

test("rejects invalid backup download size limits", async () => {
  const sdr = makeSdr();
  for (const maxBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(serializeStoreBackup({ sdr, maxBytes }), TypeError);
  }
});


test("rejects non-canonical timestamps and non-JSON backup objects without invoking getters", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const base = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Unsafe", "store.currency": "USD" }
  };
  for (const createdAt of ["2026-12-14", "2026-12-14T12:00:00Z", "0"]) {
    await assert.rejects(
      restoreStoreBackup({ sdr, schema, backup: { ...base, createdAt } }),
      error => error.statusCode === 400
    );
  }

  let getterCalls = 0;
  const valuesWithGetter = { ...base.values };
  Object.defineProperty(valuesWithGetter, "store.name", {
    enumerable: true,
    get() { getterCalls += 1; return "Unsafe"; }
  });
  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup: { ...base, values: valuesWithGetter } }),
    error => error.statusCode === 400
  );
  assert.equal(getterCalls, 0);

  const inherited = Object.assign(Object.create({ unexpected: true }), base);
  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup: inherited }),
    error => error.statusCode === 400
  );
  assert.deepEqual(await sdr.values(), { "store.name": "Safe", "store.currency": "USD" });
});


test("rejects hidden backup properties instead of silently ignoring them", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const backup = {
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Changed", "store.currency": "MAD" }
  };
  Object.defineProperty(backup.values, "hidden", {
    configurable: true,
    enumerable: false,
    value: "must not be ignored"
  });
  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup }),
    error => error.statusCode === 400
  );
  assert.deepEqual(await sdr.values(), { "store.name": "Safe", "store.currency": "USD" });
});


test("snapshots backup records without invoking Proxy get traps", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const originalValues = { "store.name": "Proxy restored", "store.currency": "MAD" };
  let getCalls = 0;
  const proxiedValues = new Proxy(originalValues, {
    get(target, key, receiver) {
      getCalls += 1;
      return Reflect.get(target, key, receiver);
    }
  });
  const backup = new Proxy({
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: proxiedValues
  }, {
    get(target, key, receiver) {
      getCalls += 1;
      return Reflect.get(target, key, receiver);
    }
  });

  await restoreStoreBackup({ sdr, schema, backup });
  assert.equal(getCalls, 0);
  assert.deepEqual(await sdr.values(), originalValues);
});

test("rejects backup proxies whose descriptor reflection fails without changing data", async () => {
  const sdr = makeSdr({ "store.name": "Safe", "store.currency": "USD" });
  const backup = new Proxy({
    format: "sdr-store-backup",
    version: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    values: { "store.name": "Unsafe", "store.currency": "MAD" }
  }, {
    ownKeys() { throw new Error("blocked reflection"); }
  });

  await assert.rejects(
    restoreStoreBackup({ sdr, schema, backup }),
    error => error.statusCode === 400
  );
  assert.deepEqual(await sdr.values(), { "store.name": "Safe", "store.currency": "USD" });
});
