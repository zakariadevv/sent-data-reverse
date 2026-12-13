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
}
