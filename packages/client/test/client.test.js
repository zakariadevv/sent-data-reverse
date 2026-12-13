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
