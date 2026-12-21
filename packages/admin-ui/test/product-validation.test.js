import test from "node:test";
import assert from "node:assert/strict";
import { mountSdrAdminUI } from "../src/index.js";

class FakeElement {
  constructor(tag, document) {
    this.tagName = tag;
    this.ownerDocument = document;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.textContent = "";
    this.files = [];
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
}
function fakeRoot() {
  const document = {
    defaultView: { Event: class { constructor(type) { this.type = type; } }, dispatchEvent() {} },
    createElement: (tag) => new FakeElement(tag, document)
  };
  return new FakeElement("main", document);
}
function walk(node, predicate, result = []) {
  if (predicate(node)) result.push(node);
  for (const child of node.children) walk(child, predicate, result);
  return result;
}

test("validates product catalog constraints before sending a save request", async () => {
  const root = fakeRoot();
  const initial = [
    { id: "canvas-bag", name: "Canvas bag", description: "A bag", price: 24 },
    { id: "ceramic-mug", name: "Ceramic mug", description: "A mug", price: 18 }
  ];
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/schema")) return { ok: true, status: 200, json: async () => ({
      schema: { "products.catalog": { type: "array", editor: "products", default: initial } }
    }) };
    if (url.endsWith("/stored-values")) return { ok: true, status: 200, json: async () => ({
      values: { "products.catalog": { exists: false } }
    }) };
    if (url.endsWith("/values") && !options.method) return { ok: true, status: 200, json: async () => ({
      values: { "products.catalog": initial }
    }) };
    if (options.method === "PUT") return { ok: true, status: 200, json: async () => ({
      value: JSON.parse(options.body).value
    }) };
    throw new Error("Unexpected request: " + url);
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const productInputs = walk(root, node => node.tagName === "input" && node.name?.startsWith("product-"));
  const validationMessages = walk(root, node => node.className === "sdr-product-validation-status");
  assert.equal(validationMessages.length, 2);
  for (const input of productInputs) {
    assert.ok(input.getAttribute("id"));
    assert.equal(input.getAttribute("aria-describedby"), "sdr-" + input.name.replace(/-([^-]+)$/, "-validation"));
  }
  assert.deepEqual(
    productInputs.map(input => input.getAttribute("id")),
    [...new Set(productInputs.map(input => input.getAttribute("id")))]
  );
  const inputs = () => walk(root, node => node.tagName === "input" && node.type !== "file");
  const save = () => walk(root, node => node.tagName === "button").find(node => node.textContent === "Save");
  const status = () => walk(root, node => node.tagName === "p" && node.getAttribute("role") === "status")[0];
  const putCount = () => calls.filter(call => call.options.method === "PUT").length;

  inputs()[4].value = "canvas-bag";
  await save().listeners.click();
  assert.equal(putCount(), 0);
  assert.match(status().textContent, /unique/i);

  inputs()[4].value = "Invalid ID!";
  await save().listeners.click();
  assert.equal(putCount(), 0);
  assert.match(status().textContent, /lowercase/i);

  inputs()[4].value = "ceramic-mug";
  inputs()[6].value = "-1";
  await save().listeners.click();
  assert.equal(putCount(), 0);
  assert.match(status().textContent, /between 0 and 1,000,000/i);

  inputs()[6].value = "18";
  walk(root, node => node.tagName === "textarea")[1].value = "x".repeat(501);
  await save().listeners.click();
  assert.equal(putCount(), 0);
  assert.match(status().textContent, /at most 500/i);

  walk(root, node => node.tagName === "textarea")[1].value = "A mug";
  inputs()[7].value = "0".repeat(2049);
  await save().listeners.click();
  assert.equal(putCount(), 0);
  assert.match(status().textContent, /2,048/i);

  inputs()[7].value = "https://cdn.example.com/mug.jpg";
  await save().listeners.click();
  assert.equal(putCount(), 1);
  dashboard.destroy();
});
