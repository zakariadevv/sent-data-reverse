import test from "node:test";
import assert from "node:assert/strict";
import { Agent, createServer, request as httpRequest } from "node:http";
import { createSdrAdminHandler } from "../src/http-handler.js";

const values = { "site.title": "Hello", "site.enabled": true };
const admin = {
  async getSchema() { return { "site.title": { type: "string" } }; },
  async getValues() { return structuredClone(values); },
  async getStoredValues() { return { "site.title": { exists: true, value: values["site.title"] } }; },
  async getValue(key) { if (!Object.hasOwn(values, key)) { const e = new Error("Unknown key"); e.status = 404; throw e; } return values[key]; },
  async setValue(key, value) { if (!Object.hasOwn(values, key)) { const e = new Error("Unknown key"); e.status = 404; throw e; } values[key] = value; return value; },
  async resetValue(key) { if (!Object.hasOwn(values, key)) { const e = new Error("Unknown key"); e.status = 404; throw e; } values[key] = key === "site.title" ? "Hello" : true; return values[key]; }
};

async function requestWithAgent(agent, base, route, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }
    const outgoing = httpRequest(new URL(route, base), { method, agent, headers }, (incoming) => {
      const chunks = [];
      const socketPort = incoming.socket.remotePort;
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => resolve({
        status: incoming.statusCode,
        socketPort,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); }
  finally { await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
}

test("requires host application authorization for every route", async () => {
  let checks = 0;
  const handler = createSdrAdminHandler({ admin, authorize: async () => { checks++; return false; } });
  await withServer(handler, async (base) => {
    assert.equal((await fetch(base + "/sdr/admin-api/schema")).status, 401);
    assert.equal((await fetch(base + "/sdr/admin-api/values/site.title", { method: "PUT", body: JSON.stringify({ value: "No" }) })).status, 401);
    assert.equal(checks, 2);
  });
});

test("drains unauthorized and unmatched admin requests before keep-alive reuse", async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const handler = createSdrAdminHandler({ admin, authorize: async () => false });
  try {
    await withServer(handler, async (base) => {
      const unauthorized = await requestWithAgent(agent, base, "/sdr/admin-api/values/site.title", {
        method: "PUT",
        body: JSON.stringify({ value: "Blocked" })
      });
      assert.equal(unauthorized.status, 401);

      const unmatched = await requestWithAgent(agent, base, "/outside", {
        method: "POST",
        body: JSON.stringify({ ignored: true })
      });
      assert.equal(unmatched.status, 404);
      assert.equal(unmatched.socketPort, unauthorized.socketPort);
    });
  } finally {
    agent.destroy();
  }
});

test("serves schema and values after host authorization", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async (request) => request.headers.cookie === "session=valid" });
  await withServer(handler, async (base) => {
    const response = await fetch(base + "/sdr/admin-api/schema", { headers: { cookie: "session=valid" } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).schema, { "site.title": { type: "string" } });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  });
});

test("supports update, read and reset without exposing an SDR token", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const update = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "Changed" })
    });
    assert.equal((await update.json()).value, "Changed");
    const read = await fetch(base + "/sdr/admin-api/values/site.title");
    assert.equal((await read.json()).value, "Changed");
    const reset = await fetch(base + "/sdr/admin-api/values/site.title", { method: "DELETE" });
    assert.equal((await reset.json()).value, "Hello");
  });
});

test("validates input, limits body size, and maps upstream errors", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true, maxBodyBytes: 16 });
  await withServer(handler, async (base) => {
    const missing = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ other: 1 })
    });
    assert.equal(missing.status, 400);
    const large = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "a".repeat(100) })
    });
    assert.equal(large.status, 413);
    const unknown = await fetch(base + "/sdr/admin-api/values/missing");
    assert.equal(unknown.status, 404);
  });
});

test("drains oversized JSON request bodies before returning 413", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true, maxBodyBytes: 16 });
  await withServer(handler, async (base) => {
    const oversized = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "x".repeat(100) })
    });
    assert.equal(oversized.status, 413);
    assert.match((await oversized.json()).error, /too large/i);
    const following = await fetch(base + "/sdr/admin-api/values/site.title");
    assert.equal(following.status, 200);
  });
});

test("validates handler configuration", () => {
  assert.throws(() => createSdrAdminHandler({ admin, authorize: true }), /authorize/);
  assert.throws(() => createSdrAdminHandler({ admin, authorize() {}, basePath: "/bad/" }), /basePath/);
  assert.throws(() => createSdrAdminHandler({ admin, authorize() {}, maxBodyBytes: Number.MAX_SAFE_INTEGER + 1 }), /maxBodyBytes/);
  assert.throws(() => createSdrAdminHandler({ admin, authorize() {}, maxBodyBytes: 1.5 }), /maxBodyBytes/);
});


test("exposes stored values and forwards conditional update expectations", async () => {
  let receivedOptions;
  const conditionalAdmin = {
    ...admin,
    async setValue(key, value, options) { receivedOptions = options; values[key] = value; return value; }
  };
  const handler = createSdrAdminHandler({ admin: conditionalAdmin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const stored = await fetch(base + "/sdr/admin-api/stored-values");
    assert.deepEqual((await stored.json()).values["site.title"], { exists: true, value: "Hello" });
    const update = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "New", expectedStoredValueExists: true, expectedStoredValue: "Hello" })
    });
    assert.equal(update.status, 200);
    assert.deepEqual(receivedOptions, { expectedStoredValueExists: true, expectedStoredValue: "Hello" });
  });
});


test("forwards conditional reset expectations through the bridge", async () => {
  let received;
  const conditionalAdmin = { ...admin, async resetValue(key, options) { received = options; return "Hello"; } };
  const handler = createSdrAdminHandler({ admin: conditionalAdmin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const response = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedStoredValueExists: true, expectedStoredValue: "Old" })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { expectedStoredValueExists: true, expectedStoredValue: "Old" });
  });
});


test("requires JSON content types for update and reset bodies", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const update = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ value: "Ignored" })
    });
    assert.equal(update.status, 415);
    assert.match((await update.json()).error, /Content-Type/);

    const reset = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "DELETE",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({})
    });
    assert.equal(reset.status, 415);
    const following = await fetch(base + "/sdr/admin-api/values/site.title");
    assert.equal(following.status, 200);
  });
});

test("accepts structured JSON media types for admin updates", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const response = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT",
      headers: { "content-type": "application/vnd.sdr+json; charset=utf-8" },
      body: JSON.stringify({ value: "Typed correctly" })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).value, "Typed correctly");
  });
});


test("rejects malformed UTF-8 JSON before forwarding an admin update", async () => {
  let writes = 0;
  const guardedAdmin = {
    ...admin,
    async setValue(key, value) { writes++; return value; }
  };
  const handler = createSdrAdminHandler({ admin: guardedAdmin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const response = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: Buffer.from([0x7b, 0x22, 0x76, 0x61, 0x6c, 0x75, 0x65, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d])
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /valid UTF-8 JSON/i);
    assert.equal(writes, 0);
  });
});


test("returns 405 and an Allow header for unsupported collection methods", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    for (const [path, method, allowed] of [
      ["/sdr/admin-api/schema", "POST", "GET"],
      ["/sdr/admin-api/values", "PUT", "GET"],
      ["/sdr/admin-api/stored-values", "DELETE", "GET"]
    ]) {
      const response = await fetch(base + path, { method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), allowed);
      assert.match((await response.json()).error, /method not allowed/i);
    }
    const unknown = await fetch(base + "/sdr/admin-api/not-a-route", { method: "POST" });
    assert.equal(unknown.status, 404);
  });
});


test("drains bodies for unsupported per-key methods before returning 405", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const unsupported = await fetch(base + "/sdr/admin-api/values/site.title", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "this body is not accepted"
    });
    assert.equal(unsupported.status, 405);
    assert.equal(unsupported.headers.get("allow"), "GET, PUT, DELETE");
    assert.match((await unsupported.json()).error, /method not allowed/i);

    const following = await fetch(base + "/sdr/admin-api/values/site.title");
    assert.equal(following.status, 200);
    assert.equal((await following.json()).value, values["site.title"]);
  });
});


test("drains bodies for unsupported collection methods before returning 405", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    for (const path of ["/sdr/admin-api/values", "/sdr/admin-api/stored-values"]) {
      const rejected = await fetch(base + path, { method: "POST", headers: { "content-type": "text/plain" }, body: "unsupported collection payload" });
      assert.equal(rejected.status, 405);
      assert.equal(rejected.headers.get("allow"), "GET");
      const following = await fetch(base + "/sdr/admin-api/values/site.title");
      assert.equal(following.status, 200);
    }
  });
});

test("rejects encoded path separators in admin value keys", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    for (const encodedKey of ["site%2Ftitle", "site%5Ctitle"]) {
      const response = await fetch(base + "/sdr/admin-api/values/" + encodedKey);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /Invalid key/);
    }
  });
});

test("drains request bodies for unknown admin API routes", async () => {
  const handler = createSdrAdminHandler({ admin, authorize: async () => true });
  await withServer(handler, async (base) => {
    const missing = await fetch(base + "/sdr/admin-api/not-a-route", { method: "POST", headers: { "content-type": "text/plain" }, body: "unhandled payload" });
    assert.equal(missing.status, 404);
    const following = await fetch(base + "/sdr/admin-api/values/site.title");
    assert.equal(following.status, 200);
  });
});


test("enforces the core schema key format at the admin HTTP boundary", async () => {
 const handler=createSdrAdminHandler({admin,authorize:async()=>true});
 await withServer(handler,async(base)=>{
  for(const key of ["bad%20key","%2Ehidden","a%2Fb","a%5Cb","x".repeat(129)]){
   const response=await fetch(base+"/sdr/admin-api/values/"+key);
   assert.equal(response.status,400,key);
   assert.match((await response.json()).error,/Invalid key/);
  }
  assert.equal((await fetch(base+"/sdr/admin-api/values/site.title")).status,200);
 });
});

test("drains malformed encoded-key request bodies before returning 400", async () => {
 const handler=createSdrAdminHandler({admin,authorize:async()=>true});
 await withServer(handler,async(base)=>{
  const response=await fetch(base+"/sdr/admin-api/values/%E0%A4%A",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({value:"ignored"})});
  assert.equal(response.status,400);
  assert.equal((await fetch(base+"/sdr/admin-api/values/site.title")).status,200);
 });
});
