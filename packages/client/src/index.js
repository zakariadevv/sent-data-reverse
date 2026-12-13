const SAFE_ATTRIBUTES = new Set(["title", "alt", "placeholder", "aria-label", "value", "lang", "dir"]);

function readBinding(element, values) {
  const key = element.getAttribute("data-sdr");
  if (!key || !Object.hasOwn(values, key)) return;
  const value = values[key];
  const attribute = element.getAttribute("data-sdr-attr");
  const text = value === null || value === undefined ? "" :
    typeof value === "string" ? value : String(value);
  if (attribute === null) {
    element.textContent = text;
    return;
  }
  if (!SAFE_ATTRIBUTES.has(attribute.toLowerCase())) {
    throw new TypeError(`Unsupported SDR binding attribute: ${attribute}`);
  }
  element.setAttribute(attribute, text);
}

/**
 * Bind DOM elements marked with data-sdr="key" to explicitly public SDR values.
 * Text is written with textContent; optional attributes are restricted to a safe allowlist.
 * No admin credential is accepted or sent by this client.
 */
export function connectSdr({
  endpoint = "/sdr/public/values",
  root = globalThis.document,
  fetchImpl = globalThis.fetch,
  pollInterval = 0,
  onUpdate = () => {},
  onError = () => {}
} = {}) {
  if (!root || typeof root.querySelectorAll !== "function") {
    throw new TypeError("root must support querySelectorAll().");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");
  if (!Number.isFinite(pollInterval) || pollInterval < 0) {
    throw new TypeError("pollInterval must be a non-negative number.");
  }

  let stopped = false;
  let timer;
  let inFlight;
  let lastSnapshot;

  async function refresh() {
    if (stopped) return {};
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "omit",
        cache: "no-store"
      });
      if (!response.ok) throw new Error(`SDR public request failed: ${response.status}`);
      const payload = await response.json();
      if (!payload || !payload.values || typeof payload.values !== "object" || Array.isArray(payload.values)) {
        throw new TypeError("SDR public endpoint returned an invalid values object.");
      }
      for (const element of root.querySelectorAll("[data-sdr]")) {
        try { readBinding(element, payload.values); } catch (error) { onError(error); }
      }
      const snapshot = JSON.stringify(payload.values);
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        try { onUpdate(payload.values); } catch (error) { onError(error); }
      }
      return payload.values;
    })();
    try { return await inFlight; }
    finally { inFlight = undefined; }
  }

  function schedule() {
    if (stopped || pollInterval === 0) return;
    timer = setTimeout(async () => {
      try { await refresh(); } catch (error) { onError(error); }
      schedule();
    }, pollInterval);
  }

  const ready = refresh().then((values) => {
    schedule();
    return values;
  }).catch((error) => {
    onError(error);
    schedule();
    throw error;
  });

  return Object.freeze({
    ready,
    refresh,
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  });
}
