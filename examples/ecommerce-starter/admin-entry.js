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
    refresh.type = "button";
    refresh.textContent = "Refresh usage";
    refresh.addEventListener("click", loadImageUsage);
    usageRoot.replaceChildren(heading, details, refresh);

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
    window.addEventListener("sdr:image-storage-updated", loadImageUsage);
    window.addEventListener("pagehide", () => {
      window.removeEventListener("sdr:image-storage-updated", loadImageUsage);
    }, { once: true });
    loadImageUsage();
  }
}
