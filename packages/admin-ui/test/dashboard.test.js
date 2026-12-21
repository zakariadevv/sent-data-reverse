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
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  files = [];
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) { delete this.attributes[name]; }
}
function fakeRoot() {
  const dispatchedEvents = [];
  const document = {
    defaultView: {
      Event: class { constructor(type) { this.type = type; } },
      dispatchEvent(event) { dispatchedEvents.push(event.type); }
    },
    dispatchedEvents,
    createElement: (tag) => new FakeElement(tag, document)
  };
  return new FakeElement("main", document);
}
function walk(node, predicate, result = []) {
  if (predicate(node)) result.push(node);
  for (const child of node.children) walk(child, predicate, result);
  return result;
}

test("renders schema fields without HTML interpretation and loads values", async () => {
  const root = fakeRoot();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const payload = url.endsWith("/schema")
      ? { schema: { "site.title": { type: "string", default: "<script>bad</script>" }, "site.live": { type: "boolean", default: true } } }
      : url.endsWith("/stored-values")
        ? { values: { "site.title": { exists: false }, "site.live": { exists: false } } }
        : { values: { "site.title": "<script>bad</script>", "site.live": true } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  assert.equal(calls.length, 3);
  assert.equal(root.children[0].textContent, "SDR settings");
  const labels = walk(root, (node) => node.tagName === "label");
  assert.equal(labels.length, 2);
  assert.equal(labels[0].textContent, "site.title");
  const textInputs = walk(root, (node) => node.tagName === "input" && node.type === "text");
  assert.equal(textInputs[0].value, "<script>bad</script>");
  assert.equal(textInputs[0].children.length, 0);
  dashboard.destroy();
  assert.equal(root.children.length, 0);
});

test("saves and resets a value through the same-origin bridge", async () => {
  const root = fakeRoot();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    let payload;
    if (url.endsWith("/schema")) payload = { schema: { "site.title": { type: "string", default: "Default" } } };
    else if (url.endsWith("/stored-values")) payload = { values: { "site.title": { exists: true, value: "Current" } } };
    else if (url.endsWith("/values")) payload = { values: { "site.title": "Current" } };
    else if (options.method === "PUT") payload = { value: JSON.parse(options.body).value };
    else payload = { value: "Default", reset: true };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl, headers: () => ({ "x-csrf-token": "csrf" }) });
  await dashboard.ready;
  const input = walk(root, (node) => node.tagName === "input")[0];
  input.value = "Updated";
  const buttons = walk(root, (node) => node.tagName === "button");
  await buttons[0].listeners.click();
  assert.equal(calls.at(-1).options.method, "PUT");
  assert.equal(calls.at(-1).options.headers["x-csrf-token"], "csrf");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    value: "Updated", expectedStoredValueExists: true, expectedStoredValue: "Current"
  });
  await buttons[1].listeners.click();
  assert.equal(calls.at(-1).options.method, "DELETE");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    expectedStoredValueExists: true, expectedStoredValue: "Updated"
  });
  assert.equal(input.value, "Default");
  assert.ok(calls.every((call) => !JSON.stringify(call.options).includes("Bearer")));
});

test("rejects unsafe or invalid configuration", () => {
  assert.throws(() => mountSdrAdminUI({ root: fakeRoot(), apiBase: "https://example.com/api" }), /same-origin/);
  assert.throws(() => mountSdrAdminUI({ root: {}, apiBase: "/api" }), /DOM element/);
});


test("reloads the latest value after a concurrent-edit conflict", async () => {
  const root = fakeRoot();
  let latest = "Original";
  let putCount = 0;
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith("/schema")) {
      return { ok: true, status: 200, json: async () => ({
        schema: { "site.title": { type: "string", default: "Default" } }
      }) };
    }
    if (url.endsWith("/stored-values")) {
      return { ok: true, status: 200, json: async () => ({
        values: { "site.title": { exists: true, value: latest } }
      }) };
    }
    if (url.endsWith("/values")) {
      return { ok: true, status: 200, json: async () => ({
        values: { "site.title": latest }
      }) };
    }
    if (options.method === "PUT") {
      putCount++;
      latest = "Changed by another editor";
      return { ok: false, status: 409, json: async () => ({
        error: "Concurrent modification detected.", code: "SDR_CONFLICT"
      }) };
    }
    throw new Error("Unexpected request");
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  let input = walk(root, (node) => node.tagName === "input")[0];
  input.value = "My stale edit";
  let save = walk(root, (node) => node.tagName === "button")[0];
  await save.listeners.click();
  input = walk(root, (node) => node.tagName === "input")[0];
  assert.equal(input.value, "Changed by another editor");
  assert.equal(putCount, 1);
  assert.match(walk(root, (node) => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent, /changed elsewhere/i);
  dashboard.destroy();
});


test("reloads the latest value after a concurrent reset conflict", async () => {
  const root = fakeRoot();
  let latest = "Original";
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith("/schema")) return { ok: true, status: 200, json: async () => ({ schema: { "site.title": { type: "string", default: "Default" } } }) };
    if (url.endsWith("/stored-values")) return { ok: true, status: 200, json: async () => ({ values: { "site.title": { exists: true, value: latest } } }) };
    if (url.endsWith("/values")) return { ok: true, status: 200, json: async () => ({ values: { "site.title": latest } }) };
    if (options.method === "DELETE") {
      latest = "Changed elsewhere";
      return { ok: false, status: 409, json: async () => ({ error: "Concurrent modification detected.", code: "SDR_CONFLICT" }) };
    }
    throw new Error("Unexpected request");
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const reset = walk(root, (node) => node.tagName === "button")[1];
  await reset.listeners.click();
  const input = walk(root, (node) => node.tagName === "input")[0];
  assert.equal(input.value, "Changed elsewhere");
  assert.match(walk(root, (node) => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent, /changed elsewhere/i);
  dashboard.destroy();
});


test("two independent admin dashboards cannot overwrite each other's stale edits", async () => {
  let storedValue = "Original";
  const schema = { "site.title": { type: "string", default: "Default" } };

  const makeFetch = () => async (url, options = {}) => {
    if (url.endsWith("/schema")) {
      return { ok: true, status: 200, json: async () => ({ schema }) };
    }
    if (url.endsWith("/stored-values")) {
      return { ok: true, status: 200, json: async () => ({
        values: { "site.title": { exists: true, value: storedValue } }
      }) };
    }
    if (url.endsWith("/values") && !options.method) {
      return { ok: true, status: 200, json: async () => ({
        values: { "site.title": storedValue }
      }) };
    }
    if (options.method === "PUT") {
      const body = JSON.parse(options.body);
      if (body.expectedStoredValueExists !== true || body.expectedStoredValue !== storedValue) {
        return { ok: false, status: 409, json: async () => ({
          error: "Concurrent modification detected.", code: "SDR_CONFLICT"
        }) };
      }
      storedValue = body.value;
      return { ok: true, status: 200, json: async () => ({ value: storedValue }) };
    }
    throw new Error("Unexpected request: " + url);
  };

  const firstRoot = fakeRoot();
  const secondRoot = fakeRoot();
  const first = mountSdrAdminUI({ root: firstRoot, fetchImpl: makeFetch() });
  const second = mountSdrAdminUI({ root: secondRoot, fetchImpl: makeFetch() });
  await Promise.all([first.ready, second.ready]);

  const firstInput = walk(firstRoot, (node) => node.tagName === "input")[0];
  const secondInput = walk(secondRoot, (node) => node.tagName === "input")[0];
  firstInput.value = "Saved by dashboard one";
  secondInput.value = "Stale edit from dashboard two";

  const firstSave = walk(firstRoot, (node) => node.tagName === "button")[0];
  const secondSave = walk(secondRoot, (node) => node.tagName === "button")[0];
  await firstSave.listeners.click();
  assert.equal(storedValue, "Saved by dashboard one");

  await secondSave.listeners.click();
  assert.equal(storedValue, "Saved by dashboard one");
  assert.equal(walk(secondRoot, (node) => node.tagName === "input")[0].value, "Saved by dashboard one");
  assert.match(
    walk(secondRoot, (node) => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent,
    /changed elsewhere/i
  );

  first.destroy();
  second.destroy();
});


test("renders schema labels, descriptions and placeholders as plain text", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "store.name": {
          type: "string",
          label: "Store display name",
          description: "<img src=x onerror=alert(1)> Choose the name customers see.",
          placeholder: "Example: Atlas Market",
          default: "Atlas"
        } } }
      : url.endsWith("/stored-values")
        ? { values: { "store.name": { exists: false } } }
        : { values: { "store.name": "Atlas" } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const labels = walk(root, (node) => node.tagName === "label");
  const help = walk(root, (node) => node.tagName === "p" && node.className === "sdr-admin-help");
  const input = walk(root, (node) => node.tagName === "input")[0];
  assert.equal(labels[0].textContent, "Store display name");
  assert.equal(help[0].textContent, "<img src=x onerror=alert(1)> Choose the name customers see.");
  assert.equal(input.placeholder, "Example: Atlas Market");
  assert.equal(input.value, "Atlas");
  dashboard.destroy();
});


test("groups related settings and places ungrouped fields under General", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: {
          "store.name": { type: "string", group: "Store", label: "Name", default: "Atlas" },
          "store.tagline": { type: "string", group: "Store", label: "Tagline", default: "Useful things" },
          "store.currency": { type: "string", label: "Currency", default: "USD" }
        } }
      : url.endsWith("/stored-values")
        ? { values: {
            "store.name": { exists: false },
            "store.tagline": { exists: false },
            "store.currency": { exists: false }
          } }
        : { values: {
            "store.name": "Atlas",
            "store.tagline": "Useful things",
            "store.currency": "USD"
          } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const groups = walk(root, (node) => node.className === "sdr-admin-group");
  const titles = walk(root, (node) => node.className === "sdr-admin-group-title");
  assert.equal(groups.length, 2);
  assert.deepEqual(titles.map((node) => node.textContent), ["Store", "General"]);
  assert.equal(walk(groups[0], (node) => node.className === "sdr-admin-field").length, 2);
  assert.equal(walk(groups[1], (node) => node.className === "sdr-admin-field").length, 1);
  dashboard.destroy();
});


test("renders select options and saves only a declared option", async () => {
  const root = fakeRoot();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/schema")) return { ok: true, status: 200, json: async () => ({
      schema: { "store.region": { type: "select", label: "Region", options: ["MA", "FR", "US"], default: "MA" } }
    }) };
    if (url.endsWith("/stored-values")) return { ok: true, status: 200, json: async () => ({
      values: { "store.region": { exists: true, value: "MA" } }
    }) };
    if (url.endsWith("/values") && !options.method) return { ok: true, status: 200, json: async () => ({
      values: { "store.region": "MA" }
    }) };
    if (options.method === "PUT") return { ok: true, status: 200, json: async () => ({
      value: JSON.parse(options.body).value
    }) };
    throw new Error("Unexpected request");
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const select = walk(root, (node) => node.tagName === "select")[0];
  assert.equal(select.value, "MA");
  assert.deepEqual(select.children.map((option) => option.value), ["MA", "FR", "US"]);
  select.value = "FR";
  await walk(root, (node) => node.tagName === "button")[0].listeners.click();
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    value: "FR", expectedStoredValueExists: true, expectedStoredValue: "MA"
  });
  select.value = "NOT-ALLOWED";
  await walk(root, (node) => node.tagName === "button")[0].listeners.click();
  assert.equal(calls.at(-1).options.method, "PUT");
  assert.match(
    walk(root, (node) => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent,
    /available options/i
  );
  dashboard.destroy();
});


test("rejects select fields without valid option metadata", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "store.region": { type: "select", options: [] } } }
      : url.endsWith("/stored-values")
        ? { values: { "store.region": { exists: false } } }
        : { values: { "store.region": "MA" } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  assert.match(
    walk(root, (node) => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent,
    /non-empty string options array/i
  );
  dashboard.destroy();
});


test("edits product catalog with structured fields instead of JSON", async () => {
  const root = fakeRoot();
  const calls = [];
  const initial = [{ id: "mug", name: "Mug", description: "Coffee mug", price: 12 }];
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
    throw new Error("Unexpected request");
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const productInputs = walk(root, (node) => node.tagName === "input" && node.type !== "file");
  const descriptionInput = walk(root, (node) => node.tagName === "textarea")[0];
  assert.equal(productInputs.length, 4);
  assert.equal(descriptionInput.value, "Coffee mug");
  assert.equal(descriptionInput.attributes.maxlength, "500");
  assert.equal(descriptionInput.rows, 4);
  assert.equal(descriptionInput.attributes["aria-describedby"], "sdr-product-0-validation");
  const imageStatus = walk(root, (node) => node.className === "sdr-product-image-status")[0];
  assert.equal(imageStatus.textContent, "Missing product image.");
  const firstHeading = walk(root, (node) => node.tagName === "h3")[0];
  assert.equal(firstHeading.textContent, "Mug");
  assert.equal(productInputs[0].attributes.maxlength, "64");
  assert.equal(productInputs[0].attributes.required, "");
  assert.equal(productInputs[0].attributes.pattern, "[a-z0-9-]{1,64}");
  assert.equal(productInputs[1].attributes.maxlength, "100");
  assert.equal(productInputs[1].attributes.required, "");
  assert.equal(productInputs[2].attributes.required, "");
  assert.equal(productInputs[2].attributes.min, "0");
  assert.equal(productInputs[2].attributes.max, "1000000");
  assert.equal(productInputs[2].attributes.step, "any");
  assert.equal(productInputs[2].attributes.inputmode, "decimal");
  assert.equal(productInputs[3].attributes.maxlength, "2048");
  productInputs[1].value = "Travel mug";
  productInputs[1].listeners.input();
  assert.equal(firstHeading.textContent, "Travel mug");
  const productFileInput = walk(root, node => node.tagName === "input" && node.type === "file")[0];
  const removeImage = walk(root, node => node.tagName === "button" && node.textContent === "Remove image")[0];
  const moveUp = walk(root, node => node.tagName === "button" && node.textContent === "Move up")[0];
  assert.equal(productFileInput.attributes["aria-label"], "Choose image file for Travel mug");
  assert.equal(removeImage.attributes["aria-label"], "Remove image from Travel mug");
  assert.equal(moveUp.attributes["aria-label"], "Move Travel mug up");
  const removeProduct = walk(root, node => node.tagName === "button" && node.textContent === "Remove product")[0];
  const uploadProductImage = walk(root, node => node.tagName === "button" && node.textContent === "Upload image")[0];
  const browseProductImages = walk(root, node => node.tagName === "button" && node.textContent === "Choose existing image")[0];
  assert.equal(removeProduct.attributes["aria-label"], "Remove Travel mug");
  assert.equal(uploadProductImage.attributes["aria-label"], "Upload image for Travel mug");
  assert.equal(browseProductImages.attributes["aria-label"], "Choose existing image for Travel mug");
  const summary = walk(root, (node) => node.className === "sdr-product-image-summary")[0];
  const catalogSummary = walk(root, (node) => node.className === "sdr-product-catalog-summary")[0];
  const addProduct = walk(root, node => node.tagName === "button" && node.textContent === "Add product")[0];
  assert.equal(addProduct.attributes["aria-label"], "Add product to catalog");
  assert.equal(addProduct.attributes["aria-describedby"], "sdr-product-catalog-summary");
  assert.equal(catalogSummary.attributes.id, "sdr-product-catalog-summary");
  assert.equal(summary.textContent, "1 missing image(s); 0 invalid image URL(s).");
  assert.equal(catalogSummary.textContent, "1 of 100 products in the catalog.");
  const validationSummary = walk(root, node => node.className === "sdr-product-validation-summary")[0];
  assert.equal(validationSummary.textContent, "All product details are valid.");
  assert.equal(validationSummary.attributes["data-state"], "valid");
  productInputs[2].value = "-4";
  productInputs[2].listeners.input();
  assert.equal(validationSummary.textContent, "1 product(s) need attention before saving.");
  assert.equal(validationSummary.attributes["data-state"], "error");
  productInputs[2].value = "12";
  productInputs[2].listeners.input();
  assert.equal(validationSummary.textContent, "All product details are valid.");
  productInputs[3].value = "https://cdn.example.com/mug.jpg";
  productInputs[3].listeners.input();
  assert.equal(imageStatus.textContent, "Product image assigned.");
  assert.equal(summary.textContent, "All 1 products have valid images.");
  productInputs[3].value = "";
  productInputs[3].listeners.input();
  assert.equal(imageStatus.textContent, "Missing product image.");
  productInputs[1].value = "Updated mug";
  productInputs[1].listeners.input();
  assert.equal(removeProduct.attributes["aria-label"], "Remove Updated mug");
  assert.equal(uploadProductImage.attributes["aria-label"], "Upload image for Updated mug");
  assert.equal(browseProductImages.attributes["aria-label"], "Choose existing image for Updated mug");
  productInputs[2].value = "15.5";
  productInputs[3].value = "https://cdn.example.com/mug.jpg";
  const buttons = walk(root, (node) => node.tagName === "button");
  await buttons.find((button) => button.textContent === "Save").listeners.click();
  const saved = JSON.parse(calls.at(-1).options.body).value;
  assert.deepEqual(saved, [{ id: "mug", name: "Updated mug", description: "Coffee mug", price: 15.5, imageUrl: "https://cdn.example.com/mug.jpg" }]);
  dashboard.destroy();
});


test("duplicates a product with a blank ID and copied editable values", async () => {
  const root = fakeRoot();
  const initial = [{ id: "mug", name: "Mug", description: "Coffee mug", price: 12, imageUrl: "https://cdn.example.com/mug.jpg" }];
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": initial } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const duplicate = walk(root, node => node.tagName === "button" && node.textContent === "Duplicate product")[0];
  assert.equal(duplicate.attributes["aria-label"], "Duplicate Mug");
  await duplicate.listeners.click();
  const products = walk(root, node => node.className === "sdr-product-item");
  assert.equal(products.length, 2);
  const ids = walk(root, node => node.tagName === "input" && node.name?.endsWith("-id"));
  const names = walk(root, node => node.tagName === "input" && node.name?.endsWith("-name"));
  const prices = walk(root, node => node.tagName === "input" && node.name?.endsWith("-price"));
  const descriptions = walk(root, node => node.tagName === "textarea");
  const images = walk(root, node => node.tagName === "input" && node.name?.endsWith("-imageUrl"));
  assert.deepEqual(ids.map(input => input.value), ["mug", "mug-copy"]);
  assert.deepEqual(names.map(input => input.value), ["Mug", "Mug (copy)"]);
  assert.deepEqual(prices.map(input => input.value), ["12", "12"]);
  assert.deepEqual(descriptions.map(input => input.value), ["Coffee mug", "Coffee mug"]);
  assert.deepEqual(images.map(input => input.value), ["https://cdn.example.com/mug.jpg", "https://cdn.example.com/mug.jpg"]);
  const duplicateAgain = walk(root, node => node.tagName === "button" && node.textContent === "Duplicate product")[1];
  await duplicateAgain.listeners.click();
  const allIds = walk(root, node => node.tagName === "input" && node.name?.endsWith("-id"));
  assert.deepEqual(allIds.map(input => input.value), ["mug", "mug-copy", "mug-copy-2"]);
  dashboard.destroy();
});


test("creates normalized and length-safe IDs when duplicating edge-case products", async () => {
  const root = fakeRoot();
  const longId = "a".repeat(64);
  const initial = [
    { id: "Invalid ID!", name: "Café", description: "", price: 1 },
    { id: longId, name: "Long ID", description: "", price: 2 }
  ];
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": initial } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const duplicateCafe = () => walk(root, node =>
    node.tagName === "button" && node.getAttribute("aria-label") === "Duplicate Café"
  )[0];
  await duplicateCafe().listeners.click();
  await duplicateCafe().listeners.click();

  const duplicateLong = () => walk(root, node =>
    node.tagName === "button" && node.getAttribute("aria-label") === "Duplicate Long ID"
  )[0];
  await duplicateLong().listeners.click();
  await duplicateLong().listeners.click();

  const ids = walk(root, node => node.tagName === "input" && node.name?.endsWith("-id"))
    .map(input => input.value);
  assert.deepEqual(ids, [
    "Invalid ID!", "cafe-copy-2", "cafe-copy",
    longId, "a".repeat(56) + "-copy-2", "a".repeat(56) + "-copy"
  ]);
  assert.ok(ids.filter(id => id.startsWith("a")).every(id => id.length <= 64));
  dashboard.destroy();
});


test("blocks catalog saves while a product image upload is still running", async () => {
  const root = fakeRoot();
  const initial = [{ id: "bag", name: "Bag", description: "", price: 10 }];
  let finishUpload;
  const uploadPending = new Promise((resolve) => { finishUpload = resolve; });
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
    if (url.endsWith("/images") && options.method === "POST") return uploadPending;
    if (options.method === "PUT") return { ok: true, status: 200, json: async () => ({
      value: JSON.parse(options.body).value
    }) };
    throw new Error("Unexpected request: " + url);
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const fileInput = walk(root, node => node.tagName === "input" && node.type === "file")[0];
  fileInput.files = [{ type: "image/png", name: "bag.png" }];
  const upload = walk(root, node => node.tagName === "button" && node.textContent === "Upload image")[0];
  const pending = upload.listeners.click();
  assert.equal(upload.disabled, true);
  const imageUrlWhileUploading = walk(root, node => node.tagName === "input" && node.name?.endsWith("-imageUrl"))[0];
  assert.equal(imageUrlWhileUploading.disabled, true);
  const buttonsWhileUploading = walk(root, node => node.tagName === "button");
  const addWhileUploading = buttonsWhileUploading.find(button => button.textContent === "Add product");
  const removeWhileUploading = buttonsWhileUploading.find(button => button.textContent === "Remove product");
  const moveDownWhileUploading = buttonsWhileUploading.find(button => button.textContent === "Move down");
  const browseWhileUploading = buttonsWhileUploading.find(button => button.textContent === "Choose existing image");
  const duplicateWhileUploading = buttonsWhileUploading.find(button => button.textContent === "Duplicate product");
  assert.equal(addWhileUploading.disabled, true);
  assert.equal(removeWhileUploading.disabled, true);
  assert.equal(moveDownWhileUploading.disabled, true);
  assert.equal(browseWhileUploading.disabled, true);
  assert.equal(duplicateWhileUploading.disabled, true);
  await addWhileUploading.listeners.click();
  await removeWhileUploading.listeners.click();
  await moveDownWhileUploading.listeners.click();
  assert.equal(walk(root, node => node.className === "sdr-product-item").length, 1);
  const validation = walk(root, node => node.className === "sdr-product-validation-summary")[0];
  assert.equal(validation.attributes["data-state"], "error");
  assert.match(validation.textContent, /need attention/i);
  const save = walk(root, node => node.tagName === "button" && node.textContent === "Save")[0];
  await save.listeners.click();
  assert.equal(calls.some(call => call.options.method === "PUT"), false);
  assert.match(
    walk(root, node => node.tagName === "p" && node.getAttribute("role") === "status")[0].textContent,
    /upload.*finish/i
  );
  finishUpload({ ok: true, status: 201, json: async () => ({
    id: "123e4567-e89b-12d3-a456-426614174000.png",
    url: "/media/123e4567-e89b-12d3-a456-426614174000.png"
  }) });
  await pending;
  assert.equal(upload.disabled, false);
  assert.equal(imageUrlWhileUploading.disabled, false);
  assert.equal(addWhileUploading.disabled, false);
  assert.equal(removeWhileUploading.disabled, false);
  assert.equal(moveDownWhileUploading.disabled, true); // It remains disabled because this is the last product.
  assert.equal(browseWhileUploading.disabled, false);
  assert.equal(duplicateWhileUploading.disabled, false);
  assert.equal(validation.attributes["data-state"], "valid");
  dashboard.destroy();
});


test("adds and removes products in the structured catalog editor", async () => {
  const root = fakeRoot();
  const initial = [{ id: "one", name: "One", description: "", price: 1 }];
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": initial } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const catalogSummary = walk(root, node => node.className === "sdr-product-catalog-summary")[0];
  assert.equal(catalogSummary.getAttribute("role"), "status");
  assert.equal(catalogSummary.getAttribute("aria-live"), "polite");
  assert.equal(catalogSummary.textContent, "1 of 100 products in the catalog.");
  let buttons = walk(root, (node) => node.tagName === "button");
  await buttons.find((button) => button.textContent === "Add product").listeners.click();
  assert.equal(walk(root, (node) => node.tagName === "input" && node.type !== "file").length, 8);
  const summary = walk(root, (node) => node.className === "sdr-product-image-summary")[0];
  assert.equal(summary.textContent, "2 missing image(s); 0 invalid image URL(s).");
  assert.equal(catalogSummary.textContent, "2 of 100 products in the catalog.");
  buttons = walk(root, (node) => node.tagName === "button");
  const moveDown = buttons.find((button) => button.textContent === "Move down");
  assert.equal(moveDown.disabled, false);
  await moveDown.listeners.click();
  const idsAfterMove = walk(root, (node) => node.tagName === "input" && node.name?.endsWith("-id"));
  assert.deepEqual(idsAfterMove.map((input) => input.value), ["", "one"]);
  buttons = walk(root, (node) => node.tagName === "button");
  await buttons.find((button) => button.textContent === "Remove product").listeners.click();
  assert.equal(walk(root, (node) => node.tagName === "input" && node.type !== "file").length, 4);
  assert.equal(summary.textContent, "1 missing image(s); 0 invalid image URL(s).");
  dashboard.destroy();
});


test("enforces the 100-product catalog limit with clear live and accessible feedback", async () => {
  const root = fakeRoot();
  const products = Array.from({ length: 100 }, (_, index) => ({
    id: `product-${index + 1}`,
    name: `Product ${index + 1}`,
    description: "",
    price: index + 1
  }));
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: products } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": products } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const summary = walk(root, node => node.className === "sdr-product-catalog-summary")[0];
  const add = walk(root, node => node.tagName === "button" && node.textContent === "Add product")[0];
  assert.equal(summary.textContent, "Catalog limit reached: 100 of 100 products. Remove a product before adding another.");
  assert.equal(add.disabled, true);
  assert.equal(add.attributes["aria-label"], "Catalog limit reached; remove a product before adding another");
  assert.equal(add.attributes["aria-describedby"], summary.attributes.id);
  dashboard.destroy();
});


test("uploads a product image through the authenticated image endpoint", async () => {
  const root = fakeRoot();
  const calls = [];
  let uploadedUrl = "/media/123e4567-e89b-12d3-a456-426614174000.png";
  const initial = [{ id: "bag", name: "Bag", description: "", price: 2 }];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/schema")) return { ok: true, status: 200, json: async () => ({ schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }) };
    if (url.endsWith("/stored-values")) return { ok: true, status: 200, json: async () => ({ values: { "products.catalog": { exists: false } } }) };
    if (url.endsWith("/values") && !options.method) return { ok: true, status: 200, json: async () => ({ values: { "products.catalog": initial } }) };
    if (url.endsWith("/images") && options.method === "POST") return { ok: true, status: 201, json: async () => ({ id: "123e4567-e89b-12d3-a456-426614174000.png", url: uploadedUrl }) };
    throw new Error("Unexpected request");
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl, headers: () => ({ "x-csrf-token": "csrf" }) });
  await dashboard.ready;
  const fileInput = walk(root, (node) => node.tagName === "input" && node.type === "file")[0];
  assert.equal(fileInput.attributes["aria-label"], "Choose image file for Bag");
  const productRegion = walk(root, node => node.tagName === "section" && node.className === "sdr-product-item")[0];
  assert.equal(productRegion.attributes["aria-labelledby"], "sdr-product-0-heading");
  const uploadStatus = walk(root, node => node.className === "sdr-product-upload-status")[0];
  assert.equal(uploadStatus.attributes.role, "status");
  assert.equal(uploadStatus.attributes["aria-live"], "polite");
  fileInput.files = [{ type: "image/png", name: "bag.png" }];
  const upload = walk(root, (node) => node.tagName === "button").find((button) => button.textContent === "Upload image");
  await upload.listeners.click();
  assert.equal(calls.at(-1).url, "/sdr/images");
  assert.equal(calls.at(-1).options.headers["x-csrf-token"], "csrf");
  assert.equal(calls.at(-1).options.headers["content-type"], "image/png");
  const imageUrl = walk(root, (node) => node.tagName === "input" && node.type === "text").at(-1);
  assert.equal(imageUrl.value, uploadedUrl);
  assert.deepEqual(root.ownerDocument.dispatchedEvents, ["sdr:image-storage-updated"]);

  uploadedUrl = "/media/not-a-canonical-id.png";
  await upload.listeners.click();
  assert.equal(imageUrl.value, "/media/123e4567-e89b-12d3-a456-426614174000.png");
  assert.match(walk(root, node => node.tagName === "small" && node.textContent.includes("invalid media path"))[0].textContent, /invalid media path/i);
  assert.deepEqual(root.ownerDocument.dispatchedEvents, [
    "sdr:image-storage-updated",
    "sdr:image-storage-updated"
  ]);
  dashboard.destroy();
});


test("selects an existing uploaded image from the authenticated media library", async () => {
  const root = fakeRoot();
  const calls = [];
  const initial = [{ id: "bag", name: "Bag", description: "Canvas", price: 10 }];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/schema")) return { ok: true, status: 200, json: async () => ({ schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }) };
    if (url.endsWith("/stored-values")) return { ok: true, status: 200, json: async () => ({ values: { "products.catalog": { exists: false } } }) };
    if (url.endsWith("/values") && !options.method) return { ok: true, status: 200, json: async () => ({ values: { "products.catalog": initial } }) };
    if (url === "/admin/images") return { ok: true, status: 200, json: async () => ({ images: [
      { id: "123e4567-e89b-12d3-a456-426614174000.png", url: "/media/123e4567-e89b-12d3-a456-426614174000.png", contentType: "image/png" },
      { id: "unsafe", url: "javascript:alert(1)", contentType: "text/html" }
    ] }) };
    return { ok: true, status: 200, json: async () => ({ value: initial }) };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const buttons = walk(root, node => node.tagName === "button");
  await buttons.find(button => button.textContent === "Choose existing image").listeners.click();
  const picker = walk(root, node => node.tagName === "select").find(node => node.attributes["aria-label"] === "Choose an uploaded image for Bag");
  assert.ok(picker);
  assert.equal(picker.attributes["aria-label"], "Choose an uploaded image for Bag");
  const filterForBag = walk(root, node => node.tagName === "input" && node.attributes["aria-label"] === "Filter uploaded images for Bag")[0];
  assert.ok(filterForBag);
  const useForBag = walk(root, node => node.tagName === "button" && node.textContent === "Use selected image")[0];
  assert.equal(useForBag.attributes["aria-label"], "Use selected image for Bag");
  const uploadStatus = walk(root, node => node.className === "sdr-product-upload-status")[0];
  assert.ok(uploadStatus.attributes.id);
  for (const control of [filterForBag, picker, useForBag]) {
    assert.equal(control.attributes["aria-describedby"], uploadStatus.attributes.id);
  }
  assert.equal(filterForBag.attributes.maxlength, "128");
  assert.equal(picker.children.length, 2);
  const productName = walk(root, node => node.tagName === "input" && node.name?.endsWith("-name"))[0];
  productName.value = "Travel Bag";
  productName.listeners.input();
  assert.equal(filterForBag.attributes["aria-label"], "Filter uploaded images for Travel Bag");
  assert.equal(picker.attributes["aria-label"], "Choose an uploaded image for Travel Bag");
  assert.equal(useForBag.attributes["aria-label"], "Use selected image for Travel Bag");
  const filter = filterForBag;
  filter.value = "webp";
  filter.listeners.input();
  assert.equal(picker.children.length, 1);
  assert.equal(picker.children[0].textContent, "Select an image");
  filter.value = "123e4567";
  filter.listeners.input();
  assert.equal(picker.children.length, 2);
  picker.value = "/media/123e4567-e89b-12d3-a456-426614174000.png";
  const use = walk(root, node => node.tagName === "button").find(button => button.textContent === "Use selected image");
  use.listeners.click();
  const imageUrl = walk(root, node => node.tagName === "input" && node.name?.endsWith("-imageUrl"))[0];
  assert.equal(imageUrl.value, picker.value);
  assert.ok(calls.some(call => call.url === "/admin/images" && call.options.credentials === "same-origin"));
  dashboard.destroy();
});

test("previews only safe HTTPS and local media product image URLs", async () => {
  const root = fakeRoot();
  const initial = [{
    id: "bag",
    name: "Canvas bag",
    description: "",
    price: 10,
    imageUrl: "https://cdn.example.com/bag.jpg"
  }];
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: initial } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": initial } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const preview = walk(root, node => node.tagName === "img")[0];
  assert.ok(preview);
  assert.equal(preview.hidden, false);
  assert.equal(preview.src, "https://cdn.example.com/bag.jpg");
  assert.equal(preview.attributes.referrerpolicy, "no-referrer");

  const imageUrl = walk(root, node => node.tagName === "input" && typeof node.name === "string" && node.name.endsWith("-imageUrl"))[0];
  imageUrl.value = "javascript:alert(1)";
  imageUrl.listeners.input();
  assert.equal(imageUrl.attributes["aria-invalid"], "true");
  assert.equal(preview.hidden, true);
  assert.equal(preview.src, "");
  const imageStatus = walk(root, node => node.className === "sdr-product-image-status")[0];
  assert.equal(imageStatus.textContent, "Invalid image URL. Use HTTPS or an uploaded media path.");
  const summary = walk(root, node => node.className === "sdr-product-image-summary")[0];
  assert.equal(summary.textContent, "0 missing image(s); 1 invalid image URL(s).");

  imageUrl.value = "https://cdn.example.com/old.png";
  imageUrl.listeners.input();
  const clearImage = walk(root, node => node.tagName === "button").find(button => button.textContent === "Remove image");
  assert.ok(clearImage);
  clearImage.listeners.click();
  assert.equal(imageUrl.value, "");
  assert.equal(preview.hidden, true);
  assert.equal(preview.src, "");

  imageUrl.value = "/media/------------------------------------.png";
  imageUrl.listeners.input();
  assert.equal(preview.hidden, true);
  assert.equal(imageStatus.textContent, "Invalid image URL. Use HTTPS or an uploaded media path.");

  imageUrl.value = "/media/123e4567-e89b-12d3-a456-426614174000.png";
  imageUrl.listeners.input();
  assert.equal(imageUrl.attributes["aria-invalid"], undefined);
  assert.equal(preview.hidden, false);
  assert.equal(preview.src, imageUrl.value);
  assert.equal(imageStatus.textContent, "Product image assigned.");
  assert.equal(summary.textContent, "All 1 products have valid images.");

  dashboard.destroy();
});


test("shows live product field validation and duplicate ID errors", async () => {
  const root = fakeRoot();
  const products = [
    { id: "bag", name: "Canvas bag", description: "", price: 12, imageUrl: "" },
    { id: "hat", name: "Sun hat", description: "", price: 8, imageUrl: "" }
  ];
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "products.catalog": { type: "array", editor: "products", default: products } } }
      : url.endsWith("/stored-values")
        ? { values: { "products.catalog": { exists: false } } }
        : { values: { "products.catalog": products } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  const inputs = walk(root, node => node.tagName === "input" && typeof node.name === "string" && node.name.endsWith("-id"));
  assert.equal(inputs.length, 2);
  inputs[1].value = "bag";
  inputs[1].listeners.input();
  assert.equal(inputs[0].attributes["aria-invalid"], "true");
  assert.equal(inputs[1].attributes["aria-invalid"], "true");
  const statuses = walk(root, node => node.className === "sdr-product-validation-status");
  assert.equal(inputs[0].attributes["aria-errormessage"], statuses[0].attributes.id);
  assert.equal(inputs[1].attributes["aria-errormessage"], statuses[1].attributes.id);
  assert.match(statuses[0].textContent, /unique/);
  inputs[1].value = "sun-hat";
  inputs[1].listeners.input();
  assert.equal(inputs[0].attributes["aria-invalid"], undefined);
  assert.equal(inputs[1].attributes["aria-invalid"], undefined);
  assert.equal(inputs[0].attributes["aria-errormessage"], undefined);
  assert.equal(inputs[1].attributes["aria-errormessage"], undefined);
  assert.match(statuses[1].textContent, /valid/);
  const price = walk(root, node => node.tagName === "input" && typeof node.name === "string" && node.name.endsWith("-price"))[0];
  price.value = "-1";
  price.listeners.input();
  assert.equal(price.attributes["aria-invalid"], "true");
  assert.equal(price.attributes["aria-errormessage"], statuses[0].attributes.id);
  assert.match(statuses[0].textContent, /Price must/);
  dashboard.destroy();
});


test("renders long-form string fields with the schema textarea editor", async () => {
  const root = fakeRoot();
  const longText = "A description for any kind of application.";
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "content.description": {
          type: "string",
          editor: "textarea",
          rows: 8,
          maxLength: 500,
          label: "Description",
          placeholder: "Write a description",
          default: longText
        } } }
      : url.endsWith("/stored-values")
        ? { values: { "content.description": { exists: false } } }
        : { values: { "content.description": longText } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const textareas = walk(root, (node) => node.tagName === "textarea");
  assert.equal(textareas.length, 1);
  assert.equal(textareas[0].value, longText);
  assert.equal(textareas[0].rows, 8);
  assert.equal(textareas[0].maxLength, 500);
  assert.equal(textareas[0].placeholder, "Write a description");

  textareas[0].value = "Updated application description.";
  await walk(root, (node) => node.tagName === "button" && node.textContent === "Save")[0].listeners.click();
  dashboard.destroy();
});

test("uses safe default rows for invalid textarea metadata", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: { "content.description": { type: "string", editor: "textarea", rows: 100, default: "Text" } } }
      : url.endsWith("/stored-values")
        ? { values: { "content.description": { exists: false } } }
        : { values: { "content.description": "Text" } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;
  assert.equal(walk(root, (node) => node.tagName === "textarea")[0].rows, 4);
  dashboard.destroy();
});


test("shows accessible live character counts for limited string fields", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: {
          "site.tagline": { type: "string", maxLength: 20, default: "Hello" },
          "content.description": { type: "string", editor: "textarea", maxLength: 100, default: "Short text" }
        } }
      : url.endsWith("/stored-values")
        ? { values: {} }
        : { values: { "site.tagline": "Hello", "content.description": "Short text" } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const counters = walk(root, node => node.className === "sdr-admin-character-count");
  assert.equal(counters.length, 2);
  assert.equal(counters[0].textContent, "5/20 characters");
  assert.equal(counters[1].textContent, "10/100 characters");
  assert.equal(counters[0].attributes["aria-live"], "polite");

  const tagline = walk(root, node => node.tagName === "input" && node.name === "site.tagline")[0];
  tagline.value = "A much longer tagline";
  tagline.listeners.input();
  assert.equal(counters[0].textContent, "21/20 characters");
  assert.equal(counters[0].attributes["data-limit-reached"], "true");

  const description = walk(root, node => node.tagName === "textarea" && node.name === "content.description")[0];
  description.value = "Updated";
  description.listeners.input();
  assert.equal(counters[1].textContent, "7/100 characters");
  assert.equal(counters[1].attributes["data-limit-reached"], "false");
  dashboard.destroy();
});


test("validates and formats object and array JSON fields in the admin dashboard", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith("/schema")
      ? { schema: {
          "content.settings": { type: "object", default: { theme: "dark", enabled: true } },
          "content.items": { type: "array", default: ["one", "two"] }
        } }
      : url.endsWith("/stored-values")
        ? { values: {} }
        : { values: {
            "content.settings": { theme: "dark", enabled: true },
            "content.items": ["one", "two"]
          } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const editors = walk(root, node => node.tagName === "textarea" && node.name?.startsWith("content."));
  assert.equal(editors.length, 2);
  const statuses = walk(root, node => node.className === "sdr-admin-json-status");
  assert.equal(statuses.length, 2);
  assert.equal(statuses[0].textContent, "Valid JSON object.");
  assert.equal(statuses[1].textContent, "Valid JSON array.");

  editors[0].value = '{"theme":"light",}';
  editors[0].listeners.input();
  assert.equal(statuses[0].attributes["data-state"], "error");
  assert.equal(editors[0].attributes["aria-invalid"], "true");

  editors[0].value = '{"theme":"light","enabled":false}';
  const formatButtons = walk(root, node => node.tagName === "button" && node.textContent === "Format JSON");
  assert.equal(formatButtons[0].attributes["aria-label"], "Format JSON for content.settings");
  const saveButtons = walk(root, node => node.tagName === "button" && node.textContent === "Save");
  const resetButtons = walk(root, node => node.tagName === "button" && node.textContent === "Reset to default");
  assert.equal(saveButtons[0].attributes["aria-label"], "Save content.settings");
  assert.equal(resetButtons[0].attributes["aria-label"], "Reset content.settings to default");
  formatButtons[0].listeners.click();
  assert.equal(editors[0].value, '{\n  "theme": "light",\n  "enabled": false\n}');
  assert.equal(statuses[0].textContent, "Valid JSON object.");

  editors[1].value = '{"not":"an array"}';
  editors[1].listeners.input();
  assert.equal(statuses[1].textContent, "Expected a JSON array.");
  assert.equal(statuses[1].attributes["data-state"], "error");
  dashboard.destroy();
});


test("associates schema field descriptions with their controls for assistive technology", async () => {
  const root = fakeRoot();
  const fetchImpl = async (url) => {
    const payload = url.endsWith('/schema')
      ? { schema: {
          "site.title": { type: "string", label: "Site title", description: "Shown in the browser tab and page header.", maxLength: 80, default: "Example" },
          "site.layout": { type: "object", description: "Provide the layout settings as a JSON object.", default: { columns: 2 } }
        } }
      : url.endsWith('/stored-values')
        ? { values: {} }
        : { values: { "site.title": "Example", "site.layout": { columns: 2 } } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const dashboard = mountSdrAdminUI({ root, fetchImpl });
  await dashboard.ready;

  const title = walk(root, node => node.tagName === "input" && node.name === "site.title")[0];
  const titleHelp = walk(root, node => node.attributes.id === "sdr-admin-help-0")[0];
  assert.ok(titleHelp);
  assert.equal(titleHelp.textContent, "Shown in the browser tab and page header.");
  assert.equal(title.attributes["aria-describedby"], "sdr-admin-character-count-0 sdr-admin-help-0");
  const titleCount = walk(root, node => node.className === "sdr-admin-character-count")[0];
  assert.equal(titleCount.textContent, "7/80 characters");

  const json = walk(root, node => node.tagName === "textarea" && node.name === "site.layout")[0];
  const jsonHelp = walk(root, node => node.attributes.id === "sdr-admin-help-1")[0];
  assert.ok(jsonHelp);
  assert.equal(json.attributes["aria-describedby"], "sdr-admin-json-status-1 sdr-admin-help-1");
  const jsonStatus = walk(root, node => node.attributes.id === "sdr-admin-json-status-1")[0];
  assert.equal(jsonStatus.textContent, "Valid JSON object.");
  dashboard.destroy();
});
