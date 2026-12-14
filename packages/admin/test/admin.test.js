import test from "node:test";
import assert from "node:assert/strict";
import { createSdrAdmin } from "../src/index.js";

const token = "0123456789abcdef0123456789abcdef";
function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}
const json = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return payload; }
});

test("reads schema and values using bearer auth", async () => {
  const fetchImpl = fakeFetch(async (url) => json(url.endsWith("/schema")
    ? { schema: { title: { type: "string" } } } : { values: { title: "Hi" } }));
  const admin = createSdrAdmin({ baseUrl: "https://example.test/", token, fetchImpl });
  assert.deepEqual(await admin.getSchema(), { title: { type: "string" } });
  assert.deepEqual(await admin.getValues(), { title: "Hi" });
  assert.equal(fetchImpl.calls[0].options.headers.authorization, `Bearer ${token}`);
  assert.equal(fetchImpl.calls[0].options.cache, "no-store");
});

test("encodes keys and supports get, update, and reset", async () => {
  const fetchImpl = fakeFetch(async (url, options) => {
    assert.match(url, /title%2Fmain$/);
    if (options.method === "PUT") {
      assert.deepEqual(JSON.parse(options.body), { value: "New" });
      return json({ value: "New" });
    }
    if (options.method === "DELETE") {
      if (options.body) assert.deepEqual(JSON.parse(options.body), { expectedStoredValueExists: true, expectedStoredValue: "Old" });
      return json({ value: "Default", reset: true });
    }
    return json({ value: "Current" });
  });
  const admin = createSdrAdmin({ baseUrl: "https://example.test", token, fetchImpl });
  assert.equal(await admin.getValue("title/main"), "Current");
  assert.equal(await admin.setValue("title/main", "New"), "New");
  assert.equal(await admin.resetValue("title/main", { expectedStoredValueExists: true, expectedStoredValue: "Old" }), "Default");
});

test("surfaces API errors with status and rejects weak configuration", async () => {
  const admin = createSdrAdmin({
    baseUrl: "https://example.test", token,
    fetchImpl: async () => json({ error: "Unauthorized" }, 401)
  });
  await assert.rejects(admin.getValues(), (error) => error.status === 401 && /Unauthorized/.test(error.message));
  assert.throws(() => createSdrAdmin({ baseUrl: "example.test", token }), /absolute/);
  assert.throws(() => createSdrAdmin({ baseUrl: "https://example.test", token: "weak" }), /32 characters/);
});


test("reads stored-value metadata and sends conditional update expectations", async () => {
  const fetchImpl = fakeFetch(async (url, options) => {
    if (url.endsWith("/stored-values")) return json({ values: { title: { exists: false } } });
    assert.deepEqual(JSON.parse(options.body), {
      value: "Updated", expectedStoredValueExists: true, expectedStoredValue: "Old"
    });
    return json({ value: "Updated" });
  });
  const admin = createSdrAdmin({ baseUrl: "https://example.test", token, fetchImpl });
  assert.deepEqual(await admin.getStoredValues(), { title: { exists: false } });
  assert.equal(await admin.setValue("title", "Updated", {
    expectedStoredValueExists: true, expectedStoredValue: "Old"
  }), "Updated");
});
