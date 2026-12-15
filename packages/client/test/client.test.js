import test from "node:test";
import assert from "node:assert/strict";
import { connectSdr } from "../src/index.js";

function element(key, attribute = null) {
  const attrs = new Map([["data-sdr", key]]);
  if (attribute !== null) attrs.set("data-sdr-attr", attribute);
  return {
    textContent: "",
    setAttribute(name, value) { attrs.set(name, value); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    attrs
  };
}

function root(elements) {
  return { querySelectorAll(selector) {
    assert.equal(selector, "[data-sdr]");
    return elements;
  }};
}

test("binds public values as text without interpreting HTML", async () => {
  const node = element("site.title");
  const client = connectSdr({
    root: root([node]),
    fetchImpl: async () => ({ ok: true, json: async () => ({ values: { "site.title": "<b>Hello</b>" } }) })
  });
  await client.ready;
  assert.equal(node.textContent, "<b>Hello</b>");
  client.stop();
});

test("supports only safe text attributes", async () => {
  const node = element("site.description", "aria-label");
  const client = connectSdr({
    root: root([node]),
    fetchImpl: async () => ({ ok: true, json: async () => ({ values: { "site.description": "Store" } }) })
  });
  await client.ready;
  assert.equal(node.attrs.get("aria-label"), "Store");
  client.stop();
});

test("reports unsafe attributes and never applies them", async () => {
  const node = element("site.url", "onclick");
  const errors = [];
  const client = connectSdr({
    root: root([node]),
    onError: (error) => errors.push(error),
    fetchImpl: async () => ({ ok: true, json: async () => ({ values: { "site.url": "alert(1)" } }) })
  });
  await client.ready;
  assert.equal(node.attrs.has("onclick"), false);
  assert.equal(errors.length, 1);
  client.stop();
});

test("rejects failed requests and invalid polling values", async () => {
  assert.throws(() => connectSdr({ root: root([]), fetchImpl: async () => ({}), pollInterval: -1 }), /non-negative/);
  const client = connectSdr({
    root: root([]),
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) })
  });
  await assert.rejects(client.ready, /503/);
  client.stop();
});


test("calls onUpdate for initial and changed public values, not unchanged polls", async () => {
  const updates = [];
  let current = "First";
  const client = connectSdr({
    root: root([]),
    onUpdate: values => updates.push(values["site.title"]),
    fetchImpl: async () => ({ ok: true, json: async () => ({ values: { "site.title": current } }) })
  });
  await client.ready;
  await client.refresh();
  current = "Second";
  await client.refresh();
  assert.deepEqual(updates, ["First", "Second"]);
  client.stop();
});

test("reports onUpdate callback errors without breaking refresh", async () => {
  const errors = [];
  const client = connectSdr({
    root: root([]),
    onUpdate: () => { throw new Error("render failed"); },
    onError: error => errors.push(error.message),
    fetchImpl: async () => ({ ok: true, json: async () => ({ values: { "site.title": "Store" } }) })
  });
  await client.ready;
  assert.deepEqual(errors, ["render failed"]);
  client.stop();
});

test("retries failed polling with backoff and recovers", async () => {
  let attempts = 0;
  const updates = [];
  const errors = [];
  const client = connectSdr({
    root: root([]),
    pollInterval: 5,
    maxRetryInterval: 20,
    onUpdate: values => updates.push(values["site.title"]),
    onError: error => errors.push(error.message),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ values: { "site.title": "Recovered" } }) };
    }
  });
  await assert.rejects(client.ready, /503/);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.ok(attempts >= 2);
  assert.deepEqual(updates, ["Recovered"]);
  assert.equal(errors.length, 1);
  client.stop();
});

test("stop aborts an active request and prevents late updates", async () => {
  let resolveFetch;
  let signal;
  const updates = [];
  const client = connectSdr({
    root: root([]),
    onUpdate: values => updates.push(values),
    fetchImpl: (_url, options) => {
      signal = options.signal;
      return new Promise(resolve => { resolveFetch = resolve; });
    }
  });
  client.stop();
  assert.equal(signal.aborted, true);
  resolveFetch({ ok: true, json: async () => ({ values: { "site.title": "Late" } }) });
  await client.ready;
  assert.deepEqual(updates, []);
});

test("validates retry interval bounds", () => {
  assert.throws(() => connectSdr({
    root: root([]), fetchImpl: async () => ({}), pollInterval: 100, maxRetryInterval: 50
  }), /greater than or equal/);
});


test("SSE transport applies initial and live snapshots and closes on stop", async () => {
  let instance;
  class FakeEventSource {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.listeners = new Map();
      this.closed = false;
      instance = this;
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(values) { this.listeners.get("update")({ data: JSON.stringify({ values }) }); }
    close() { this.closed = true; }
  }
  const node = element("site.title");
  const updates = [];
  const client = connectSdr({
    root: root([node]),
    transport: "sse",
    eventsEndpoint: "/custom/events",
    eventSourceImpl: FakeEventSource,
    onUpdate: values => updates.push(values["site.title"])
  });
  assert.equal(instance.url, "/custom/events");
  assert.deepEqual(instance.options, { withCredentials: false });
  instance.emit({ "site.title": "First" });
  await client.ready;
  assert.equal(node.textContent, "First");
  instance.emit({ "site.title": "Live" });
  assert.equal(node.textContent, "Live");
  assert.deepEqual(updates, ["First", "Live"]);
  client.stop();
  assert.equal(instance.closed, true);
});

test("SSE transport validates EventSource availability", () => {
  assert.throws(() => connectSdr({
    root: root([]), transport: "sse", eventSourceImpl: undefined
  }), /EventSource implementation/);
});


test("SSE transport reconciles to the latest snapshot after a reconnect", async () => {
  let instance;
  class ReconnectingEventSource {
    constructor() {
      this.listeners = new Map();
      this.closed = false;
      instance = this;
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(values) { this.listeners.get("update")({ data: JSON.stringify({ values }) }); }
    disconnect() { this.onerror?.(new Error("connection lost")); }
    close() { this.closed = true; }
  }

  const node = element("site.title");
  const updates = [];
  const errors = [];
  const client = connectSdr({
    root: root([node]),
    transport: "sse",
    eventSourceImpl: ReconnectingEventSource,
    onUpdate: values => updates.push(values["site.title"]),
    onError: error => errors.push(error.message)
  });

  instance.emit({ "site.title": "Before disconnect" });
  await client.ready;
  instance.disconnect();
  assert.equal(errors.length, 1);

  // EventSource reconnects automatically; the server's first event on each
  // connection is a fresh authoritative snapshot, not a replay of old events.
  instance.emit({ "site.title": "Latest after reconnect" });
  assert.equal(node.textContent, "Latest after reconnect");
  assert.deepEqual(updates, ["Before disconnect", "Latest after reconnect"]);

  client.stop();
  assert.equal(instance.closed, true);
});


test("a throwing onError callback cannot stop polling recovery", async () => {
  let attempts = 0;
  const updates = [];
  const client = connectSdr({
    root: root([]),
    pollInterval: 5,
    maxRetryInterval: 10,
    onError: () => { throw new Error("consumer logger failed"); },
    onUpdate: values => updates.push(values["site.title"]),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ values: { "site.title": "Recovered safely" } }) };
    }
  });
  await assert.rejects(client.ready, /503/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(attempts >= 2);
  assert.deepEqual(updates, ["Recovered safely"]);
  client.stop();
});
