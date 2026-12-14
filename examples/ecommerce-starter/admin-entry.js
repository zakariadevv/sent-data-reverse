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

  const usageRoot = document.querySelector("#sdr-image-usage");
  if (usageRoot) {
    const heading = usageRoot.querySelector("h2") || document.createElement("h2");
    const details = document.createElement("p");
    const refresh = document.createElement("button");
    const gallery = document.createElement("div");
    const galleryStatus = document.createElement("p");
    refresh.type = "button";
    refresh.textContent = "Refresh images";
    refresh.addEventListener("click", loadImageLibrary);
    usageRoot.replaceChildren(heading, details, refresh, galleryStatus, gallery);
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
    async function loadImageUsage() {
      refresh.disabled = true;
      details.textContent = "Loading image storage usage…";
      try {
        const response = await fetch("/admin/image-usage", { credentials: "same-origin", cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error || `Could not load usage (HTTP ${response.status}).`);
        details.textContent = `${payload.count} / ${payload.maxImages} images · ${formatBytes(payload.totalBytes)} / ${formatBytes(payload.maxTotalBytes)} used · ${formatBytes(payload.maxBytesPerImage)} maximum per image`;
      } catch (error) {
        details.textContent = error.message || "Could not load image storage usage.";
      } finally {
        refresh.disabled = false;
      }
    }
    async function loadImageLibrary() {
      refresh.disabled = true;
      galleryStatus.textContent = "Loading image library…";
      try {
        const response = await fetch("/admin/images", { credentials: "same-origin", cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error || `Could not load images (HTTP ${response.status}).`);
        gallery.replaceChildren();
        if (!payload.images.length) {
          galleryStatus.textContent = "No uploaded images yet. Upload an image from a product editor to see it here.";
          return;
        }
        galleryStatus.textContent = `${payload.images.length} uploaded image(s)`;
        for (const item of payload.images) {
          const card = document.createElement("article");
          const image = document.createElement("img");
          const meta = document.createElement("p");
          const remove = document.createElement("button");
          image.src = item.url;
          image.alt = item.id;
          image.loading = "lazy";
          image.style.width = "100%";
          image.style.aspectRatio = "1";
          image.style.objectFit = "contain";
          image.style.background = "#f3f4f6";
          meta.textContent = `${item.contentType} · ${formatBytes(item.size)}`;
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
              window.dispatchEvent(new Event("sdr:image-storage-updated"));
              await loadImageLibrary();
            } catch (error) {
              galleryStatus.textContent = error.message || "Could not delete image.";
              remove.disabled = false;
            }
          });
          card.append(image, meta, remove);
          gallery.append(card);
        }
      } catch (error) {
        galleryStatus.textContent = error.message || "Could not load image library.";
      } finally {
        refresh.disabled = false;
      }
    }
    window.addEventListener("sdr:image-storage-updated", () => {
      loadImageUsage();
      loadImageLibrary();
    });
    window.addEventListener("pagehide", () => {
      window.removeEventListener("sdr:image-storage-updated", loadImageUsage);
    }, { once: true });
    loadImageUsage();
    loadImageLibrary();
  }
}
