import { mountSdrAdminUI } from "@sdr/admin-ui";
import "@sdr/admin-ui/styles.css";

const root = document.querySelector("#sdr-dashboard");
const dashboard = mountSdrAdminUI({
  root,
  apiBase: "/sdr/admin-api",
  // Integrate your framework's CSRF token here when using cookie sessions.
  headers: () => ({})
});

window.addEventListener("pagehide", () => dashboard.destroy(), { once: true });
