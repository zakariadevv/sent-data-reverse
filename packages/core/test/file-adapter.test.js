import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFileAdapter } from "../src/file-adapter.js";

async function withDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sdr-file-adapter-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("returns undefined for a missing key and persists JSON values", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    assert.equal(await adapter.get("store.title"), undefined);
    await adapter.set("store.title", { text: "Welcome", count: 2 });
    assert.deepEqual(await adapter.get("store.title"), { text: "Welcome", count: 2 });
  });
});

test("encodes keys into safe filenames and rejects unsafe keys", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    await assert.rejects(adapter.get("../outside"), /safe characters/);
    await adapter.set("page.header-title", "Hello");
    assert.equal(await adapter.get("page.header-title"), "Hello");
    const encodedKey = Buffer.from("page.header-title", "utf8").toString("base64url");
    assert.equal(await readFile(path.join(directory, `${encodedKey}.json`), "utf8"), '"Hello"');
  });
});

test("writes files with private permissions and supports deletion", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    await adapter.set("private.value", "secret");
    const filename = path.join(directory, "cHJpdmF0ZS52YWx1ZQ.json");
    const details = await stat(filename);
    assert.equal(details.mode & 0o777, 0o600);
    await adapter.delete("private.value");
    assert.equal(await adapter.get("private.value"), undefined);
    await adapter.delete("private.value");
  });
});

test("reports malformed stored JSON with a useful error", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    await adapter.set("content.body", "valid");
    const filename = path.join(directory, "Y29udGVudC5ib2R5.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(filename, "{broken", "utf8");
    await assert.rejects(adapter.get("content.body"), /invalid JSON/);
  });
});

test("requires a configured storage directory", () => {
  assert.throws(() => createFileAdapter({}), /non-empty path/);
});


test("atomically accepts only one competing compare-and-set", async () => {
  await withDirectory(async (directory) => {
    const first = createFileAdapter({ directory });
    const second = createFileAdapter({ directory });
    await first.set("store.title", "Original");

    const results = await Promise.all([
      first.compareAndSet("store.title", "Original", "First"),
      second.compareAndSet("store.title", "Original", "Second")
    ]);

    assert.equal(results.filter(Boolean).length, 1);
    assert.ok(["First", "Second"].includes(await first.get("store.title")));
  });
});

test("compare-and-set and compare-and-delete distinguish missing overrides", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    assert.equal(await adapter.compareAndSet("store.title", undefined, "Created"), true);
    assert.equal(await adapter.compareAndSet("store.title", undefined, "Wrong"), false);
    assert.equal(await adapter.compareAndDelete("store.title", "Wrong"), false);
    assert.equal(await adapter.compareAndDelete("store.title", "Created"), true);
    assert.equal(await adapter.get("store.title"), undefined);
    assert.equal(await adapter.compareAndDelete("store.title", undefined), true);
  });
});

test("ordinary writes and deletes share the same lock as conditional operations", async () => {
  await withDirectory(async (directory) => {
    const first = createFileAdapter({ directory });
    const second = createFileAdapter({ directory });
    await first.set("store.title", "Before");

    const results = await Promise.all([
      first.compareAndSet("store.title", "Before", "Conditional"),
      second.set("store.title", "Unconditional")
    ]);
    const finalValue = await first.get("store.title");
    assert.ok(["Conditional", "Unconditional"].includes(finalValue));
    if (results[0] === false) assert.equal(finalValue, "Unconditional");
  });
});

test("fails safely when a lock remains beyond the configured timeout", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory, lockTimeoutMs: 20 });
    await adapter.set("store.title", "Before");
    const lockPath = path.join(directory, "c3RvcmUudGl0bGU.json.lock");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(lockPath);
    await assert.rejects(
      adapter.compareAndSet("store.title", "Before", "After"),
      { code: "SDR_FILE_LOCK_TIMEOUT" }
    );
  });
});

test("rejects values that cannot be persisted as lossless JSON", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    const circular = {};
    circular.self = circular;
    const sparse = new Array(2);
    sparse[1] = "present";
    let getterCalls = 0;
    const negativeArrayProperty = [1];
    negativeArrayProperty["-1"] = "not an array index";
    const accessor = {};
    Object.defineProperty(accessor, "value", {
      enumerable: true,
      get() { getterCalls += 1; return "unsafe"; }
    });
    const invalid = [
      undefined, Number.NaN, Infinity, -0, 1n, () => true, new Date(), new Map(),
      circular, sparse, negativeArrayProperty, accessor, { nested: undefined }, [undefined]
    ];

    for (const value of invalid) {
      await assert.rejects(adapter.set("content.value", value), {
        name: "TypeError",
        message: "File adapter values must be lossless JSON data."
      });
      await assert.rejects(adapter.compareAndSet("content.value", undefined, value), {
        name: "TypeError",
        message: "File adapter values must be lossless JSON data."
      });
    }
    assert.equal(getterCalls, 0);
    assert.equal(await adapter.get("content.value"), undefined);
  });
});

test("accepts JSON primitives, arrays, and nested plain objects", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    const values = [null, "text", true, 0, [], [1, { nested: ["ok"] }], { safe: { count: 2 } }];
    for (let index = 0; index < values.length; index += 1) {
      await adapter.set(`value.${index}`, values[index]);
      assert.deepEqual(await adapter.get(`value.${index}`), values[index]);
    }
  });
});

test("serializes values without invoking inherited toJSON hooks", async () => {
  await withDirectory(async (directory) => {
    const adapter = createFileAdapter({ directory });
    const objectToJSON = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    const arrayToJSON = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    try {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value() { throw new Error("Object.prototype.toJSON must not run"); }
      });
      Object.defineProperty(Array.prototype, "toJSON", {
        configurable: true,
        value() { throw new Error("Array.prototype.toJSON must not run"); }
      });

      const value = { nested: ["safe", { count: 2 }] };
      await adapter.set("content.value", value);
      assert.deepEqual(await adapter.get("content.value"), value);
      await adapter.set("content.array", [1, { nested: true }]);
      assert.deepEqual(await adapter.get("content.array"), [1, { nested: true }]);
    } finally {
      if (objectToJSON) Object.defineProperty(Object.prototype, "toJSON", objectToJSON);
      else delete Object.prototype.toJSON;
      if (arrayToJSON) Object.defineProperty(Array.prototype, "toJSON", arrayToJSON);
      else delete Array.prototype.toJSON;
    }
  });
});
