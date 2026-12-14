import { mountSdrAdminUI } from "/sdr/admin-ui.js";

const root = document.querySelector("#sdr-dashboard");
const csrfResponse = await fetch("/admin/csrf", { credentials: "same-origin", cache: "no-store" });
if (!csrfResponse.ok) {
  location.assign("/admin/login");
} else {
  const { csrfToken } = await csrfResponse.json();
  const logoutToken = document.querySelector('input[name="csrfToken"]');
  if (logoutToken) logoutToken.value = csrfToken;
  const dashboard = mountSdrAdminUI({
    root,
    apiBase: "/sdr/admin-api",
    headers: () => ({ "x-csrf-token": csrfToken })
  });
  window.addEventListener("pagehide", () => dashboard.destroy(), { once: true });

  const backupRoot = document.querySelector("#sdr-backup");
  if (backupRoot) {
    const exportButton = backupRoot.querySelector("[data-backup-export]");
    const importInput = backupRoot.querySelector("[data-backup-import]");
    const status = backupRoot.querySelector("[data-backup-status]");
    exportButton?.addEventListener("click", async () => {
      exportButton.disabled = true;
      status.textContent = "Preparing backup…";
      try {
        const response = await fetch("/admin/backup", { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) throw new Error(`Backup export failed (HTTP ${response.status}).`);
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "sdr-store-backup.json";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = "Backup downloaded.";
      } catch (error) {
        status.textContent = error.message || "Could not export backup.";
      } finally {
        exportButton.disabled = false;
      }
    });
    importInput?.addEventListener("change", async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      if (file.size > 1024 * 1024) {
        status.textContent = "Backup file exceeds the 1 MiB limit.";
        importInput.value = "";
        return;
      }
      let backup;
      try {
        backup = JSON.parse(await file.text());
      } catch {
        status.textContent = "Backup file is not valid JSON.";
        importInput.value = "";
        return;
      }
      if (!backup || typeof backup !== "object" || Array.isArray(backup) ||
          backup.format !== "sdr-store-backup" || backup.version !== 1 ||
          typeof backup.createdAt !== "string" || !Number.isFinite(Date.parse(backup.createdAt)) ||
          !backup.values || typeof backup.values !== "object" || Array.isArray(backup.values)) {
        status.textContent = "This file is not a supported SDR store backup.";
        importInput.value = "";
        return;
      }
      const valueCount = Object.keys(backup.values).length;
      const createdAt = new Date(backup.createdAt).toLocaleString();
      if (!window.confirm(`Restore backup created ${createdAt} containing ${valueCount} managed values? Current store values will be replaced.`)) {
        importInput.value = "";
        return;
      }
      importInput.disabled = true;
      status.textContent = "Validating and restoring backup…";
      try {
        const response = await fetch("/admin/restore", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
          body: JSON.stringify(backup)
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || `Restore failed (HTTP ${response.status}).`);
        status.textContent = `Backup restored: ${payload.restoredKeys.length} managed values.`;
        window.location.reload();
      } catch (error) {
        status.textContent = error.message || "Could not restore backup.";
      } finally {
        importInput.disabled = false;
        importInput.value = "";
      }
    });
  }

  const usageRoot = document.querySelector("#sdr-image-usage");
  if (usageRoot) {
    const heading = usageRoot.querySelector("h2") || document.createElement("h2");
    const details = document.createElement("p");
    const usageProgress = document.createElement("progress");
    const usageRemaining = document.createElement("p");
    const refresh = document.createElement("button");
    const filter = document.createElement("input");
    const usageFilter = document.createElement("select");
    const gallery = document.createElement("div");
    const galleryStatus = document.createElement("p");
    usageProgress.max = 1;
    usageProgress.value = 0;
    usageProgress.setAttribute("aria-label", "Image storage quota used");
    usageRemaining.setAttribute("role", "status");
    refresh.type = "button";
    refresh.textContent = "Refresh images & usage";
    filter.type = "search";
    filter.placeholder = "Filter images by ID or format";
    filter.setAttribute("aria-label", "Filter media library");
    usageFilter.setAttribute("aria-label", "Filter images by product usage");
    for (const [value, label] of [
      ["all", "All images"],
      ["used", "Used by products"],
      ["unused", "Unused images"]
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      usageFilter.append(option);
    }
    refresh.addEventListener("click", async () => {
      await Promise.all([loadImageUsage(), loadImageLibrary()]);
    });
    filter.addEventListener("input", renderImageLibrary);
    usageFilter.addEventListener("change", renderImageLibrary);
    usageRoot.replaceChildren(heading, details, usageProgress, usageRemaining, refresh, filter, usageFilter, galleryStatus, gallery);
    gallery.setAttribute("aria-label", "Uploaded image library");
    gallery.style.display = "grid";
    gallery.style.gridTemplateColumns = "repeat(auto-fill, minmax(150px, 1fr))";
    gallery.style.gap = "1rem";

    function formatBytes(bytes) {
      if (bytes < 1024) return `${bytes} B`;
      const units = ["KiB", "MiB", "GiB"];
      let value = bytes / 1024;
      let unit = units[0];
      for (let index = 1; value >= 1024 && index < units.length; index += 1) {
        value /= 1024;
        unit = units[index];
      }
      return `${value.toFixed(1)} ${unit}`;
    }
    let usageRequest = 0;
    async function loadImageUsage() {
      const requestId = ++usageRequest;
      details.textContent = "Loading image storage usage…";
      try {
        const response = await fetch("/admin/image-usage", { credentials: "same-origin", cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error || `Could not load usage (HTTP ${response.status}).`);
        if (requestId !== usageRequest) return;
        const numericFields = ["count", "maxImages", "totalBytes", "maxTotalBytes", "usedImages", "unusedImages", "productAssignments", "externalImageAssignments", "invalidImageAssignments", "productsWithoutImages", "maxBytesPerImage"];
        if (numericFields.some(key => !Number.isSafeInteger(payload[key]) || payload[key] < 0) || payload.maxImages < 1 || payload.maxTotalBytes < 1 || payload.maxBytesPerImage < 1) {
          throw new Error("Image storage usage response is invalid.");
        }
        const usedRatio = Math.min(1, payload.totalBytes / payload.maxTotalBytes);
        usageProgress.max = 1;
        usageProgress.value = usedRatio;
        usageProgress.setAttribute("aria-valuetext", `${Math.round(usedRatio * 100)}% of image storage used`);
        usageRemaining.textContent = `${formatBytes(Math.max(0, payload.maxTotalBytes - payload.totalBytes))} storage remaining · ${Math.max(0, payload.maxImages - payload.count)} image slot(s) remaining`;
        details.textContent = `${payload.count} / ${payload.maxImages} images · ${formatBytes(payload.totalBytes)} / ${formatBytes(payload.maxTotalBytes)} used · ${payload.usedImages} used · ${payload.unusedImages} unused · ${payload.productAssignments} local assignments · ${payload.externalImageAssignments} external assignments · ${payload.invalidImageAssignments} invalid assignments · ${payload.productsWithoutImages} products without images · ${formatBytes(payload.maxBytesPerImage)} maximum per image`;
      } catch (error) {
        if (requestId !== usageRequest) return;
        usageProgress.value = 0;
        usageRemaining.textContent = "";
        details.textContent = error.message || "Could not load image storage usage.";
      }
    }
    let imageItems = [];
    function renderImageLibrary() {
      gallery.replaceChildren();
      const query = filter.value.trim().toLowerCase();
      const visibleItems = imageItems.filter(item => {
        const matchesQuery = `${item.id} ${item.contentType} ${item.url} ${item.productIds.join(" ")} ${item.products.map(product => product.name).join(" ")}`.toLowerCase().includes(query);
        const matchesUsage = usageFilter.value === "all" ||
          (usageFilter.value === "used" && item.products.length > 0) ||
          (usageFilter.value === "unused" && item.products.length === 0);
        return matchesQuery && matchesUsage;
      });
      if (!visibleItems.length) {
        galleryStatus.textContent = imageItems.length
          ? "No images match this filter."
          : "No uploaded images yet. Upload an image from a product editor to see it here.";
        return;
      }
      galleryStatus.textContent = `${visibleItems.length} of ${imageItems.length} uploaded image(s)`;
      for (const item of visibleItems) {
        const card = document.createElement("article");
        const image = document.createElement("img");
        const meta = document.createElement("p");
        const copy = document.createElement("button");
        const remove = document.createElement("button");
        image.src = item.url;
        image.alt = item.id;
        image.loading = "lazy";
        image.style.width = "100%";
        image.style.aspectRatio = "1";
        image.style.objectFit = "contain";
        image.style.background = "#f3f4f6";
        const date = Number.isFinite(Date.parse(item.modifiedAt))
          ? new Date(item.modifiedAt).toLocaleString()
          : "Unknown date";
        const usage = item.products.length ? `Used by: ${item.products.map(product => `${product.name} (${product.id})`).join(", ")}` : "Unused";
        meta.textContent = `${item.contentType} · ${formatBytes(item.size)} · ${date} · ${usage}`;
        copy.type = "button";
        copy.textContent = "Copy image URL";
        copy.addEventListener("click", async () => {
          try {
            if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
            await navigator.clipboard.writeText(new URL(item.url, window.location.origin).href);
            galleryStatus.textContent = "Image URL copied.";
          } catch (error) {
            galleryStatus.textContent = error.message || "Could not copy image URL.";
          }
        });
        remove.type = "button";
        remove.textContent = "Delete image";
        remove.addEventListener("click", async () => {
          if (!window.confirm("Permanently delete this image? Images assigned to products cannot be deleted.")) return;
          remove.disabled = true;
          try {
            const result = await fetch(`/admin/images/${encodeURIComponent(item.id)}`, {
              method: "DELETE",
              credentials: "same-origin",
              headers: { "x-csrf-token": csrfToken }
            });
            const body = await result.json();
            if (!result.ok) {
              const linked = body.productIds?.length ? ` Used by: ${body.productIds.join(", ")}.` : "";
              throw new Error((body.error || `Delete failed (HTTP ${result.status}).`) + linked);
            }
            await Promise.all([loadImageUsage(), loadImageLibrary()]);
          } catch (error) {
            galleryStatus.textContent = error.message || "Could not delete image.";
            remove.disabled = false;
          }
        });
        card.append(image, meta, copy, remove);
        gallery.append(card);
      }
    }
    async function loadImageLibrary() {
      refresh.disabled = true;
      galleryStatus.textContent = "Loading image library…";
      try {
        const response = await fetch("/admin/images", { credentials: "same-origin", cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error || `Could not load images (HTTP ${response.status}).`);
        if (!Array.isArray(payload.images)) throw new Error("Image library response is invalid.");
        imageItems = payload.images.filter(item =>
          item && typeof item.id === "string" &&
          typeof item.url === "string" &&
          /^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](?:jpg|png|gif|webp)$/i.test(item.url) &&
          item.url.endsWith(item.id) &&
          typeof item.contentType === "string" &&
          Array.isArray(item.productIds) && item.productIds.every(id => typeof id === "string") &&
          Array.isArray(item.products) && item.products.every(product => product && typeof product.id === "string" && typeof product.name === "string") &&
          item.products.length === item.productIds.length && item.products.every((product, index) => product.id === item.productIds[index]) &&
          Number.isSafeInteger(item.size) && item.size >= 0
        );
        renderImageLibrary();
      } catch (error) {
        imageItems = [];
        gallery.replaceChildren();
        galleryStatus.textContent = error.message || "Could not load image library.";
      } finally {
        refresh.disabled = false;
      }
    }
    const handleImageStorageUpdated = () => {
      loadImageUsage();
      loadImageLibrary();
    };
    const cleanupImageStorageListener = () => {
      window.removeEventListener("sdr:image-storage-updated", handleImageStorageUpdated);
    };
    window.addEventListener("sdr:image-storage-updated", handleImageStorageUpdated);
    window.addEventListener("pagehide", cleanupImageStorageListener, { once: true });
    loadImageUsage();
    loadImageLibrary();
  }
}
