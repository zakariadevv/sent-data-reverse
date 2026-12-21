/**
 * Browser-only SDR admin dashboard.
 * It talks only to the application's same-origin authenticated bridge.
 * Never pass an SDR admin bearer token to this module.
 */

function element(document, tag, attributes = {}, text = undefined) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "className") node.className = value;
    else if (name === "type" || name === "name" || name === "value" || name === "rows" || name === "step" || name === "placeholder") node[name] = value;
    else node.setAttribute(name, value);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}


function isSafeProductImageUrl(value) {
  if (/^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](?:jpg|png|gif|webp)$/i.test(value)) return true;
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function createUniqueProductId(sourceId, name, existingIds) {
  const normalizedName = String(name || "product")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const rawBase = /^[a-z0-9-]{1,64}$/.test(sourceId || "")
    ? sourceId.replace(/-copy(?:-\d+)?$/, "")
    : normalizedName.replace(/-copy(?:-\\d+)?$/, "");
  const base = (rawBase || "product").slice(0, 56).replace(/-+$/g, "") || "product";
  let candidate = `${base}-copy`;
  let suffix = 2;
  while (existingIds.has(candidate)) {
    const ending = `-copy-${suffix++}`;
    candidate = `${base.slice(0, 64 - ending.length).replace(/-+$/g, "")}${ending}`;
  }
  return candidate;
}


function createProductListEditor(document, initialValue, uploadImage, listImages) {
  let products = Array.isArray(initialValue) ? initialValue.map((item) => ({ ...item })) : [];
  const root = element(document, "div", { className: "sdr-product-list" });
  const rows = [];
  let addButton = null;
  function updateUploadControls() {
    const locked = rows.some((row) => row._uploading);
    for (const row of rows) {
      for (const control of row._uploadControls || []) {
        control.disabled = locked || Boolean(control._baseDisabled);
      }
    }
    if (addButton) addButton.disabled = locked || rows.length >= 100;
  }
  const imageSummary = element(document, "p", {
    className: "sdr-product-image-summary",
    role: "status",
    "aria-live": "polite"
  });
  const catalogSummary = element(document, "p", {
    className: "sdr-product-catalog-summary",
    role: "status",
    "aria-live": "polite"
  });
  const validationSummary = element(document, "p", {
    className: "sdr-product-validation-summary",
    role: "status",
    "aria-live": "polite"
  });
  const fields = [
    ["id", "Product ID", "text"],
    ["name", "Product name", "text"],
    ["description", "Description", "text"],
    ["price", "Price", "number"],
    ["imageUrl", "Image URL or uploaded image path", "text"]
  ];

  function updateImageSummary() {
    const total = rows.length;
    const missing = rows.filter((row) => !row.imageUrl.value.trim()).length;
    const invalid = rows.filter((row) => {
      const value = row.imageUrl.value.trim();
      return value.length > 0 && !isSafeProductImageUrl(value);
    }).length;
    imageSummary.textContent = total === 0
      ? "No products in the catalog."
      : missing === 0 && invalid === 0
        ? `All ${total} products have valid images.`
        : `${missing} missing image(s); ${invalid} invalid image URL(s).`;
  }

  function updateProductValidation() {
    const ids = new Map();
    for (const row of rows) {
      const id = row.id.value.trim();
      if (id) ids.set(id, (ids.get(id) || 0) + 1);
    }
    for (const row of rows) {
      const issues = [];
      const id = row.id.value.trim();
      const name = row.name.value.trim();
      const priceText = row.price.value.trim();
      const price = Number(priceText);
      const description = row.description.value;
      const imageUrl = row.imageUrl.value.trim();
      const checks = [
        [row.id, !/^[a-z0-9-]{1,64}$/.test(id) || ids.get(id) > 1],
        [row.name, name.length < 1 || name.length > 100],
        [row.description, description.length > 500],
        [row.price, !priceText || !Number.isFinite(price) || price < 0 || price > 1000000],
        [row.imageUrl, imageUrl.length > 2048 || Boolean(imageUrl && !isSafeProductImageUrl(imageUrl))]
      ];
      if (!/^[a-z0-9-]{1,64}$/.test(id)) issues.push("Use a valid product ID (1–64 lowercase letters, numbers, or hyphens).");
      else if (ids.get(id) > 1) issues.push("Product IDs must be unique.");
      if (!name || name.length > 100) issues.push("Product name must contain 1–100 characters.");
      if (description.length > 500) issues.push("Description must be at most 500 characters.");
      if (!priceText || !Number.isFinite(price) || price < 0 || price > 1000000) issues.push("Price must be between 0 and 1,000,000.");
      if (imageUrl.length > 2048 || (imageUrl && !isSafeProductImageUrl(imageUrl))) issues.push("Image URL must be HTTPS or a valid local media path (max 2,048 characters).");
      for (const [input, invalid] of checks) {
        if (invalid) {
          input.setAttribute("aria-invalid", "true");
          input.setAttribute("aria-errormessage", row._validationStatus.getAttribute("id"));
        } else {
          input.removeAttribute("aria-invalid");
          input.removeAttribute("aria-errormessage");
        }
      }
      if (row._uploading) issues.push("Wait for the product image upload to finish before saving.");
      row._validationStatus.textContent = issues.length
        ? issues.join(" ")
        : "Product details are valid.";
      row._validationStatus.setAttribute("data-state", issues.length ? "error" : "valid");
    }
    const invalidCount = rows.filter((row) => row._validationStatus.getAttribute("data-state") === "error").length;
    validationSummary.textContent = invalidCount === 0
      ? "All product details are valid."
      : `${invalidCount} product(s) need attention before saving.`;
    validationSummary.setAttribute("data-state", invalidCount === 0 ? "valid" : "error");
  }

  function render() {
    root.replaceChildren();
    rows.length = 0;
    root.append(catalogSummary, validationSummary, imageSummary);
    catalogSummary.textContent = products.length >= 100
      ? "Catalog limit reached: 100 of 100 products. Remove a product before adding another."
      : `${products.length} of 100 products in the catalog.`;
    validationSummary.textContent = products.length === 0 ? "No product details to validate." : "Checking product details…";
    products.forEach((product, index) => {
      const card = element(document, "section", {
        className: "sdr-product-item",
        "aria-labelledby": `sdr-product-${index}-heading`
      });
      const heading = element(document, "h3", {
        id: `sdr-product-${index}-heading`
      }, product.name || `Product ${index + 1}`);
      card.append(heading);
      const controls = {};
      const validationStatus = element(document, "small", {
        className: "sdr-product-validation-status",
        id: `sdr-product-${index}-validation`,
        role: "status",
        "aria-live": "polite"
      });
      const limits = { id: 64, name: 100, description: 500, imageUrl: 2048 };
      for (const [key, label, type] of fields) {
        const wrapper = element(document, "label", { className: "sdr-product-field" }, label);
        const input = element(document, key === "description" ? "textarea" : "input", {
          ...(key === "description" ? { rows: 4 } : { type }),
          id: `sdr-product-${index}-${key}`,
          name: `product-${index}-${key}`,
          "aria-describedby": `sdr-product-${index}-validation`
        });
        if (limits[key]) input.setAttribute("maxlength", String(limits[key]));
        if (key === "id") {
          input.setAttribute("required", "");
          input.setAttribute("pattern", "[a-z0-9-]{1,64}");
          input.setAttribute("title", "Use 1-64 lowercase letters, numbers, or hyphens.");
        }
        if (key === "name") input.setAttribute("required", "");
        if (key === "price") {
          input.setAttribute("required", "");
          input.setAttribute("min", "0");
          input.setAttribute("max", "1000000");
          input.setAttribute("step", "any");
          input.setAttribute("inputmode", "decimal");
        }
        input.value = product[key] == null ? "" : String(product[key]);
        wrapper.append(input);
        card.append(wrapper);
        controls[key] = input;
      }
      const imagePreview = element(document, "img", {
        className: "sdr-product-image-preview",
        alt: product.name ? `Preview of ${product.name}` : "Product image preview",
        loading: "lazy",
        referrerpolicy: "no-referrer"
      });
      imagePreview.hidden = true;
      const imageStatus = element(document, "small", {
        className: "sdr-product-image-status",
        role: "status",
        "aria-live": "polite"
      });
      function updateImagePreview() {
        const value = controls.imageUrl.value.trim();
        const safeUrl = isSafeProductImageUrl(value);
        imageStatus.textContent = !value
          ? "Missing product image."
          : safeUrl
            ? "Product image assigned."
            : "Invalid image URL. Use HTTPS or an uploaded media path.";
        updateImageSummary();
        imagePreview.hidden = !safeUrl;
        if (safeUrl) {
          imagePreview.src = value;
          imagePreview.alt = controls.name.value.trim()
            ? `Preview of ${controls.name.value.trim()}`
            : "Product image preview";
        } else {
          imagePreview.src = "";
        }
      }
      controls.imageUrl.addEventListener("input", () => {
        updateImagePreview();
        updateImageSummary();
        updateProductValidation();
      });
      controls.name.addEventListener("input", () => {
        heading.textContent = controls.name.value.trim() || `Product ${index + 1}`;
        updateAccessibleProductLabels();
        updateImagePreview();
        updateProductValidation();
      });
      updateImagePreview();

      const reorder = element(document, "div", { className: "sdr-product-actions" });
      const moveUp = element(document, "button", {
        type: "button",
        "aria-label": `Move ${product.name || `product ${index + 1}`} up`
      }, "Move up");
      moveUp._baseDisabled = index === 0;
      moveUp.disabled = moveUp._baseDisabled;
      moveUp.addEventListener("click", () => {
        if (index === 0 || rows.some((row) => row._uploading)) return;
        [products[index - 1], products[index]] = [products[index], products[index - 1]];
        render();
      });
      const moveDown = element(document, "button", {
        type: "button",
        "aria-label": `Move ${product.name || `product ${index + 1}`} down`
      }, "Move down");
      moveDown._baseDisabled = index === products.length - 1;
      moveDown.disabled = moveDown._baseDisabled;
      moveDown.addEventListener("click", () => {
        if (index >= products.length - 1 || rows.some((row) => row._uploading)) return;
        [products[index], products[index + 1]] = [products[index + 1], products[index]];
        render();
      });
      const duplicate = element(document, "button", {
        type: "button",
        "aria-label": `Duplicate ${product.name || `product ${index + 1}`}`
      }, "Duplicate product");
      duplicate._baseDisabled = products.length >= 100;
      duplicate.disabled = duplicate._baseDisabled;
      duplicate.addEventListener("click", () => {
        if (products.length >= 100 || rows.some((row) => row._uploading)) return;
        const copyName = `${(product.name || "Product").slice(0, 94)} (copy)`;
        const existingIds = new Set(products.map((item) => item.id).filter((id) => typeof id === "string"));
        const copy = {
          ...product,
          id: createUniqueProductId(product.id, copyName, existingIds),
          name: copyName
        };
        products.splice(index + 1, 0, copy);
        render();
      });
      const remove = element(document, "button", {
        type: "button",
        "aria-label": `Remove ${product.name || `product ${index + 1}`}`
      }, "Remove product");
      remove.addEventListener("click", () => {
        if (rows.some((row) => row._uploading)) return;
        products.splice(index, 1);
        render();
      });
      reorder.append(moveUp, moveDown, duplicate, remove);
      const fileInput = element(document, "input", {
        type: "file",
        accept: "image/jpeg,image/png,image/gif,image/webp",
        "aria-label": `Choose image file for ${product.name || `product ${index + 1}`}`
      });
      const clearImage = element(document, "button", {
        type: "button",
        "aria-label": `Remove image from ${product.name || `product ${index + 1}`}`
      }, "Remove image");
      clearImage.addEventListener("click", () => {
        controls.imageUrl.value = "";
        fileInput.value = "";
        uploadStatus.textContent = "Image removed from this product. Save the product to publish the change.";
        updateImagePreview();
        updateProductValidation();
      });
      function updateAccessibleProductLabels() {
        const name = controls.name.value.trim() || `product ${index + 1}`;
        moveUp.setAttribute("aria-label", `Move ${name} up`);
        moveDown.setAttribute("aria-label", `Move ${name} down`);
        fileInput.setAttribute("aria-label", `Choose image file for ${name}`);
        clearImage.setAttribute("aria-label", `Remove image from ${name}`);
        remove.setAttribute("aria-label", `Remove ${name}`);
        upload.setAttribute("aria-label", `Upload image for ${name}`);
        browse.setAttribute("aria-label", `Choose existing image for ${name}`);
        if (pickerHost._search) pickerHost._search.setAttribute("aria-label", `Filter uploaded images for ${name}`);
        if (pickerHost._picker) pickerHost._picker.setAttribute("aria-label", `Choose an uploaded image for ${name}`);
        if (pickerHost._useSelected) pickerHost._useSelected.setAttribute("aria-label", `Use selected image for ${name}`);
      }
      const upload = element(document, "button", { type: "button" }, "Upload image");
      const browse = element(document, "button", { type: "button" }, "Choose existing image");
      const uploadStatus = element(document, "small", {
        className: "sdr-product-upload-status",
        id: `sdr-product-${index}-upload-status`,
        role: "status",
        "aria-live": "polite"
      }, "");
      const pickerHost = element(document, "div", { className: "sdr-media-picker" });
      updateAccessibleProductLabels();
      browse.addEventListener("click", async () => {
        browse.disabled = true;
        uploadStatus.textContent = "Loading image library…";
        try {
          const images = (await listImages()).filter((image) =>
            typeof image?.url === "string" &&
            /^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](?:jpg|png|gif|webp)$/i.test(image.url)
          );
          if (!images.length) {
            pickerHost.replaceChildren();
            uploadStatus.textContent = "No valid uploaded images are available yet.";
            return;
          }
          const productName = controls.name.value.trim() || `product ${index + 1}`;
          const search = element(document, "input", {
            type: "search",
            placeholder: "Filter by image ID or format",
            maxlength: "128",
            "aria-label": `Filter uploaded images for ${productName}`,
            "aria-describedby": `sdr-product-${index}-upload-status`
          });
          const picker = element(document, "select", {
            "aria-label": `Choose an uploaded image for ${productName}`,
            "aria-describedby": `sdr-product-${index}-upload-status`
          });
          const useSelected = element(document, "button", {
            type: "button",
            "aria-label": `Use selected image for ${productName}`,
            "aria-describedby": `sdr-product-${index}-upload-status`
          }, "Use selected image");
          function renderOptions() {
            const query = search.value.trim().toLowerCase();
            const matches = images.filter((image) =>
              `${image.id} ${image.contentType} ${image.url}`.toLowerCase().includes(query)
            );
            picker.replaceChildren(element(document, "option", { value: "" }, "Select an image"));
            for (const image of matches) {
              picker.append(element(document, "option", { value: image.url }, `${image.id} · ${image.contentType}`));
            }
            useSelected.disabled = matches.length === 0;
            uploadStatus.textContent = matches.length
              ? `${matches.length} matching image(s). Choose one, then apply it.`
              : "No images match this filter.";
          }
          search.addEventListener("input", renderOptions);
          useSelected.addEventListener("click", () => {
            if (!picker.value) {
              uploadStatus.textContent = "Select an image first.";
              return;
            }
            controls.imageUrl.value = picker.value;
            updateImagePreview();
            updateProductValidation();
            uploadStatus.textContent = "Existing image selected. Save the product to publish the change.";
          });
          pickerHost._search = search;
          pickerHost._picker = picker;
          pickerHost._useSelected = useSelected;
          controls._uploadControls.push(search, picker, useSelected);
          updateUploadControls();
          pickerHost.replaceChildren(search, picker, useSelected);
          renderOptions();
        } catch (error) {
          uploadStatus.textContent = error.message || "Could not load the image library.";
        } finally {
          updateUploadControls();
        }
      });
      upload.addEventListener("click", async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        upload.disabled = true;
        controls._uploading = true;
        updateUploadControls();
        updateProductValidation();
        try {
          const result = await uploadImage(file);
          if (!result || typeof result.url !== "string" || !/^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](?:jpg|png|gif|webp)$/i.test(result.url)) {
            throw new Error("Image upload returned an invalid media path.");
          }
          controls.imageUrl.value = result.url;
          updateImagePreview();
          updateProductValidation();
          uploadStatus.textContent = "Image uploaded. Save the product to publish it.";
        } catch (error) {
          uploadStatus.textContent = error.message || "Image upload failed.";
        } finally {
          controls._uploading = false;
          updateUploadControls();
          updateProductValidation();
        }
      });
      card.append(validationStatus, imagePreview, imageStatus, fileInput, upload, browse, pickerHost, clearImage, uploadStatus, reorder);
      root.append(card);
      controls._uploadControls = [controls.imageUrl, fileInput, upload, browse, clearImage, moveUp, moveDown, duplicate, remove];
      controls._validationStatus = validationStatus;
      rows.push(controls);
      for (const key of ["id", "description", "price"]) {
        controls[key].addEventListener("input", updateProductValidation);
      }
    });
    updateImageSummary();
    updateProductValidation();
    const add = element(document, "button", {
      type: "button",
      "aria-label": products.length >= 100
        ? "Catalog limit reached; remove a product before adding another"
        : "Add product to catalog",
      "aria-describedby": "sdr-product-catalog-summary"
    }, "Add product");
    catalogSummary.setAttribute("id", "sdr-product-catalog-summary");
    add._baseDisabled = products.length >= 100;
    add.disabled = add._baseDisabled;
    addButton = add;
    add.addEventListener("click", () => {
      if (products.length >= 100 || rows.some((row) => row._uploading)) return;
      products.push({ id: "", name: "", description: "", price: 0, imageUrl: "" });
      render();
    });
    root.append(add);
  }

  function read() {
    if (rows.length > 100) throw new Error("The catalog cannot contain more than 100 products.");
    const ids = new Set();
    return rows.map((row) => {
      if (row._uploading) {
        throw new Error("Wait for product image uploads to finish before saving the catalog.");
      }
      const id = row.id.value.trim();
      if (!/^[a-z0-9-]{1,64}$/.test(id)) {
        throw new Error("Product IDs must be 1-64 lowercase letters, numbers, or hyphens.");
      }
      if (ids.has(id)) throw new Error("Product IDs must be unique.");
      ids.add(id);

      const name = row.name.value.trim();
      if (name.length < 1 || name.length > 100) {
        throw new Error("Product names must be 1-100 characters.");
      }
      const description = row.description.value;
      if (description.length > 500) {
        throw new Error("Product descriptions must be at most 500 characters.");
      }

      const priceText = row.price.value.trim();
      const price = Number(priceText);
      if (!priceText || !Number.isFinite(price) || price < 0 || price > 1000000) {
        throw new Error("Product prices must be between 0 and 1,000,000.");
      }

      const product = { id, name, description, price };
      const imageUrl = row.imageUrl.value.trim();
      if (imageUrl.length > 2048) {
        throw new Error("Product image URLs must be at most 2,048 characters.");
      }
      if (imageUrl) {
        if (!isSafeProductImageUrl(imageUrl)) {
          throw new Error("Product image URLs must use HTTPS or a valid local media path.");
        }
        product.imageUrl = imageUrl;
      }
      return product;
    });
  }

  render();
  return {
    root,
    read,
    set(value) {
      products = Array.isArray(value) ? value.map((item) => ({ ...item })) : [];
      render();
    }
  };
}

async function request(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    headers: {
      accept: "application/json",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers
    },
    cache: "no-store",
    credentials: "same-origin"
  });
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error(`Admin API returned an invalid response (HTTP ${response.status}).`); }
  if (!response.ok) {
    const error = new Error(payload?.error || `Admin API request failed (HTTP ${response.status}).`);
    error.status = response.status;
    if (payload?.code) error.code = payload.code;
    throw error;
  }
  return payload;
}

function parseField(definition, control) {
  if (definition.editor === "products" && definition.type === "array") return control.read();
  if (definition.type === "select") {
    if (!Array.isArray(definition.options) || !definition.options.includes(control.value)) {
      throw new Error("Choose one of the available options.");
    }
    return control.value;
  }
  if (definition.type === "boolean") return control.checked;
  if (definition.type === "number") {
    if (control.value.trim() === "") throw new Error("Enter a number.");
    const value = Number(control.value);
    if (!Number.isFinite(value)) throw new Error("Enter a valid finite number.");
    return value;
  }
  if (definition.type === "object" || definition.type === "array") {
    let value;
    try { value = JSON.parse(control.value); }
    catch { throw new Error("Enter valid JSON."); }
    if (definition.type === "array" && !Array.isArray(value)) throw new Error("This value must be a JSON array.");
    if (definition.type === "object" && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw new Error("This value must be a JSON object.");
    }
    return value;
  }
  return control.value;
}

/**
 * Mounts a schema-driven dashboard into a DOM element.
 * The API base must point to the host application's authenticated bridge.
 * headers() can provide an application CSRF header when required by its framework.
 *
 * Optional presentation metadata: label, description, placeholder, select options, and string maxLength feedback.
 * These properties affect only the dashboard; validation remains server-side.
 */
export function mountSdrAdminUI({
  root,
  apiBase = "/sdr/admin-api",
  fetchImpl = globalThis.fetch,
  headers = () => ({})
}) {
  if (!root || typeof root.replaceChildren !== "function" || !root.ownerDocument) {
    throw new TypeError("root must be a DOM element.");
  }
  if (typeof apiBase !== "string" || !apiBase.startsWith("/") || apiBase.startsWith("//") || apiBase.endsWith("/")) {
    throw new TypeError("apiBase must be a same-origin absolute path without a trailing slash.");
  }
  if (typeof fetchImpl !== "function" || typeof headers !== "function") {
    throw new TypeError("fetchImpl and headers must be functions.");
  }

  const document = root.ownerDocument;
  let destroyed = false;
  let schema = {};
  let values = {};
  let storedValues = {};
  const controls = new Map();
  const status = element(document, "p", { role: "status", "aria-live": "polite" }, "Loading SDR settings…");

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.setAttribute("data-state", isError ? "error" : "info");
  }

  async function api(path, options = {}) {
    return request(fetchImpl, apiBase + path, {
      ...options,
      headers: { ...headers(), ...(options.headers || {}) }
    });
  }

  function render() {
    if (destroyed) return;
    const heading = element(document, "h1", {}, "SDR settings");
    const description = element(document, "p", {}, "Edit only the values registered by your website developer.");
    const list = element(document, "div", { className: "sdr-admin-fields" });

    controls.clear();
    const groups = new Map();
    for (const [key, definition] of Object.entries(schema)) {
      const groupName = typeof definition.group === "string" && definition.group.trim()
        ? definition.group.trim()
        : "General";
      let group = groups.get(groupName);
      if (!group) {
        group = element(document, "section", { className: "sdr-admin-group" });
        group.append(element(document, "h2", { className: "sdr-admin-group-title" }, groupName));
        groups.set(groupName, group);
        list.append(group);
      }
      const section = element(document, "section", { className: "sdr-admin-field" });
      const label = element(document, definition.editor === "products" ? "div" : "label", { className: "sdr-admin-label" }, definition.label || key);
      const fieldKey = element(document, "small", { className: "sdr-admin-key" }, key);
      const typeHint = element(document, "small", { className: "sdr-admin-type" }, definition.type);
      const current = values[key];
      const fieldIndex = controls.size;
      let control;

      if (definition.type === "select") {
        if (!Array.isArray(definition.options) || definition.options.length === 0 ||
            definition.options.some((option) => typeof option !== "string")) {
          throw new Error(`Select field "${key}" must define a non-empty string options array.`);
        }
        control = element(document, "select", { name: key });
        for (const optionValue of definition.options) {
          control.append(element(document, "option", { value: optionValue }, optionValue));
        }
        control.value = current == null ? "" : String(current);
        label.append(control);
      } else if (definition.type === "boolean") {
        control = element(document, "input", { type: "checkbox", name: key });
        control.checked = Boolean(current);
        label.append(control);
      } else if (definition.editor === "textarea" && definition.type === "string") {
        control = element(document, "textarea", {
          name: key,
          rows: Number.isInteger(definition.rows) && definition.rows >= 2 && definition.rows <= 20
            ? definition.rows
            : 4,
          ...(typeof definition.placeholder === "string" ? { placeholder: definition.placeholder } : {})
        });
        control.value = current == null ? "" : String(current);
        if (definition.maxLength !== undefined) control.maxLength = definition.maxLength;
        label.append(control);
      } else if (definition.editor === "products" && definition.type === "array") {
        control = createProductListEditor(document, current, async (file) => {
        if (!file || !["image/jpeg", "image/png", "image/gif", "image/webp"].includes(file.type)) {
          throw new Error("Choose a JPEG, PNG, GIF, or WebP image.");
        }
        const response = await fetchImpl("/sdr/images", {
          method: "POST",
          headers: { ...headers(), "content-type": file.type },
          body: file,
          cache: "no-store",
          credentials: "same-origin"
        });
        let payload;
        try { payload = await response.json(); }
        catch { throw new Error("Image upload returned an invalid response."); }
        if (!response.ok) throw new Error(payload?.error || `Image upload failed (HTTP ${response.status}).`);
        document.defaultView?.dispatchEvent(new document.defaultView.Event("sdr:image-storage-updated"));
        return payload;
      }, async () => {
        const response = await fetchImpl("/admin/images", { headers: headers(), cache: "no-store", credentials: "same-origin" });
        let payload;
        try { payload = await response.json(); }
        catch { throw new Error("Image library returned an invalid response."); }
        if (!response.ok) throw new Error(payload?.error || `Could not load image library (HTTP ${response.status}).`);
        if (!Array.isArray(payload.images)) throw new Error("Image library response is missing its image list.");
        return payload.images;
      });
        label.append(control.root);
      } else if (definition.type === "object" || definition.type === "array") {
        control = element(document, "textarea", { name: key, rows: 6 });
        control.value = JSON.stringify(current, null, 2);
        control.setAttribute("spellcheck", "false");
        const jsonStatus = element(document, "small", {
          id: "sdr-admin-json-status-" + fieldIndex,
          className: "sdr-admin-json-status",
          role: "status",
          "aria-live": "polite"
        });
        control.setAttribute("aria-describedby", "sdr-admin-json-status-" + fieldIndex);
        const fieldName = typeof definition.label === "string" && definition.label.trim() ? definition.label.trim() : key;
        const formatJson = element(document, "button", {
          type: "button",
          "aria-label": `Format JSON for ${fieldName}`
        }, "Format JSON");
        function validateJson() {
          try {
            const parsed = JSON.parse(control.value);
            const validShape = definition.type === "array"
              ? Array.isArray(parsed)
              : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
            if (!validShape) throw new Error(definition.type === "array" ? "Expected a JSON array." : "Expected a JSON object.");
            jsonStatus.textContent = "Valid JSON " + definition.type + ".";
            jsonStatus.setAttribute("data-state", "valid");
            control.removeAttribute("aria-invalid");
          } catch (error) {
            jsonStatus.textContent = error instanceof SyntaxError
              ? "Invalid JSON. Check commas, quotes, and brackets."
              : error.message;
            jsonStatus.setAttribute("data-state", "error");
            control.setAttribute("aria-invalid", "true");
          }
        }
        control.addEventListener("input", validateJson);
        formatJson.addEventListener("click", () => {
          try {
            const parsed = JSON.parse(control.value);
            const validShape = definition.type === "array"
              ? Array.isArray(parsed)
              : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
            if (!validShape) throw new Error(definition.type === "array" ? "Expected a JSON array." : "Expected a JSON object.");
            control.value = JSON.stringify(parsed, null, 2);
            validateJson();
          } catch (error) {
            jsonStatus.textContent = error instanceof SyntaxError
              ? "Cannot format invalid JSON."
              : error.message;
            jsonStatus.setAttribute("data-state", "error");
            control.setAttribute("aria-invalid", "true");
          }
        });
        label.append(control, formatJson, jsonStatus);
        validateJson();
      } else {
        control = element(document, "input", {
          type: definition.type === "number" ? "number" : "text",
          name: key,
          ...(typeof definition.placeholder === "string" ? { placeholder: definition.placeholder } : {})
        });
        if (definition.type === "number") control.step = "any";
        control.value = current == null ? "" : String(current);
        if (definition.maxLength !== undefined && definition.type === "string") {
          control.maxLength = definition.maxLength;
        }
        label.append(control);
      }

      if (definition.type === "string" && Number.isInteger(definition.maxLength) && definition.maxLength >= 0) {
        const characterCount = element(document, "small", {
          className: "sdr-admin-character-count",
          role: "status",
          "aria-live": "polite"
        });
        characterCount.id = "sdr-admin-character-count-" + fieldIndex;
        const existingDescription = control.getAttribute("aria-describedby");
        control.setAttribute("aria-describedby", [existingDescription, characterCount.id].filter(Boolean).join(" "));
        const updateCharacterCount = () => {
          const length = control.value.length;
          characterCount.textContent = `${length}/${definition.maxLength} characters`;
          characterCount.setAttribute("data-limit-reached", length >= definition.maxLength ? "true" : "false");
        };
        control.addEventListener("input", updateCharacterCount);
        updateCharacterCount();
        section.append(characterCount);
      }

      const actions = element(document, "div", { className: "sdr-admin-actions" });
      const actionFieldName = typeof definition.label === "string" && definition.label.trim() ? definition.label.trim() : key;
      const save = element(document, "button", {
        type: "button",
        "aria-label": `Save ${actionFieldName}`
      }, "Save");
      const reset = element(document, "button", {
        type: "button",
        "aria-label": `Reset ${actionFieldName} to default`
      }, "Reset to default");
      save.addEventListener("click", async () => {
        save.disabled = true;
        try {
          const value = parseField(definition, control);
          const stored = storedValues[key] || { exists: false };
          const result = await api("/values/" + encodeURIComponent(key), {
            method: "PUT",
            body: JSON.stringify({
              value,
              expectedStoredValueExists: stored.exists === true,
              ...(stored.exists === true ? { expectedStoredValue: stored.value } : {})
            })
          });
          values[key] = result.value;
          storedValues[key] = { exists: true, value: result.value };
          if (definition.editor === "products" && definition.type === "array") control.set(result.value);
          else if (definition.type === "object" || definition.type === "array") control.value = JSON.stringify(result.value, null, 2);
          else if (definition.type === "boolean") control.checked = result.value;
          else control.value = String(result.value);
          setStatus("Saved " + key + ".");
        } catch (error) {
          if (error.status === 409 || error.code === "SDR_CONFLICT") {
            await refresh();
            setStatus("This value changed elsewhere. The latest value has been reloaded; review it before saving again.", true);
          } else {
            setStatus(error.message || "Could not save this value.", true);
          }
        } finally {
          save.disabled = false;
        }
      });
      reset.addEventListener("click", async () => {
        reset.disabled = true;
        try {
          const stored = storedValues[key] || { exists: false };
          const result = await api("/values/" + encodeURIComponent(key), {
            method: "DELETE",
            body: JSON.stringify({
              expectedStoredValueExists: stored.exists === true,
              ...(stored.exists === true ? { expectedStoredValue: stored.value } : {})
            })
          });
          values[key] = result.value;
          storedValues[key] = { exists: false };
          if (definition.editor === "products" && definition.type === "array") control.set(result.value);
          else if (definition.type === "object" || definition.type === "array") control.value = JSON.stringify(result.value, null, 2);
          else if (definition.type === "boolean") control.checked = result.value;
          else control.value = String(result.value);
          setStatus("Restored the default for " + key + ".");
        } catch (error) {
          if (error.status === 409 || error.code === "SDR_CONFLICT") {
            await refresh();
            setStatus("This value changed elsewhere. The latest value has been reloaded; review it before resetting again.", true);
          } else {
            setStatus(error.message || "Could not reset this value.", true);
          }
        } finally {
          reset.disabled = false;
        }
      });

      actions.append(save, reset);
      section.append(label, fieldKey, typeHint);
      if (typeof definition.description === "string" && definition.description.length > 0) {
        const helpId = "sdr-admin-help-" + fieldIndex;
        section.append(element(document, "p", {
          id: helpId,
          className: "sdr-admin-help"
        }, definition.description));
        if (control && typeof control.setAttribute === "function") {
          const existing = control.getAttribute("aria-describedby");
          control.setAttribute("aria-describedby", [existing, helpId].filter(Boolean).join(" "));
        }
      }
      section.append(actions);
      group.append(section);
      controls.set(key, control);
    }
    root.replaceChildren(heading, description, status, list);
  }

  async function refresh() {
    setStatus("Loading SDR settings…");
    try {
      const [schemaResult, valuesResult, storedResult] = await Promise.all([
        api("/schema"), api("/values"), api("/stored-values")
      ]);
      if (destroyed) return;
      if (!schemaResult.schema || typeof schemaResult.schema !== "object" ||
          !valuesResult.values || typeof valuesResult.values !== "object" ||
          !storedResult.values || typeof storedResult.values !== "object") {
        throw new Error("The admin API returned an invalid schema or values object.");
      }
      schema = schemaResult.schema;
      values = valuesResult.values;
      storedValues = storedResult.values;
      render();
      setStatus("Settings loaded.");
    } catch (error) {
      setStatus(error.message || "Could not load SDR settings.", true);
    }
  }

  root.replaceChildren(status);
  const ready = refresh();
  return Object.freeze({
    ready,
    refresh,
    destroy() {
      destroyed = true;
      controls.clear();
      root.replaceChildren();
    }
  });
}
