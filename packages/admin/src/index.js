/**
 * Server-side SDR management client.
 * Never instantiate this module in browser code: it requires a secret admin token.
 */
export function createSdrAdmin({ baseUrl, token, fetchImpl = globalThis.fetch }) {
  if (typeof baseUrl !== "string" || !/^https?:\/\//.test(baseUrl)) {
    throw new TypeError("baseUrl must be an absolute HTTP(S) URL.");
  }
  if (typeof token !== "string" || token.length < 32) {
    throw new TypeError("token must contain at least 32 characters.");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");

  const endpoint = baseUrl.replace(/\/+$/, "");
  async function request(path, options = {}) {
    const response = await fetchImpl(endpoint + path, {
      ...options,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...options.headers
      },
      cache: "no-store",
      credentials: "omit"
    });
    let payload;
    try { payload = await response.json(); }
    catch { throw new Error(`SDR returned a non-JSON response (HTTP ${response.status}).`); }
    if (!response.ok) {
      const error = new Error(payload?.error || `SDR request failed: ${response.status}`);
      error.status = response.status;
      if (payload?.code) error.code = payload.code;
      throw error;
    }
    return payload;
  }

  return Object.freeze({
    async getSchema() { return (await request("/sdr/schema")).schema; },
    async getValues() { return (await request("/sdr/values")).values; },
    async getStoredValues() { return (await request("/sdr/stored-values")).values; },
    async getValue(key) {
      if (typeof key !== "string" || !key) throw new TypeError("key must be a non-empty string.");
      return (await request(`/sdr/values/${encodeURIComponent(key)}`)).value;
    },
    async setValue(key, value, options = {}) {
      if (typeof key !== "string" || !key) throw new TypeError("key must be a non-empty string.");
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("setValue options must be an object.");
      }
      const body = { value };
      if (Object.hasOwn(options, "expectedStoredValueExists")) {
        if (typeof options.expectedStoredValueExists !== "boolean") {
          throw new TypeError("expectedStoredValueExists must be a boolean.");
        }
        body.expectedStoredValueExists = options.expectedStoredValueExists;
        if (options.expectedStoredValueExists) {
          if (!Object.hasOwn(options, "expectedStoredValue")) {
            throw new TypeError("expectedStoredValue is required when expectedStoredValueExists is true.");
          }
          body.expectedStoredValue = options.expectedStoredValue;
        }
      }
      return (await request(`/sdr/values/${encodeURIComponent(key)}`, {
        method: "PUT", body: JSON.stringify(body)
      })).value;
    },
    async resetValue(key, options = {}) {
      if (typeof key !== "string" || !key) throw new TypeError("key must be a non-empty string.");
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("resetValue options must be an object.");
      }
      const body = {};
      if (Object.hasOwn(options, "expectedStoredValueExists")) {
        if (typeof options.expectedStoredValueExists !== "boolean") {
          throw new TypeError("expectedStoredValueExists must be a boolean.");
        }
        body.expectedStoredValueExists = options.expectedStoredValueExists;
        if (options.expectedStoredValueExists) {
          if (!Object.hasOwn(options, "expectedStoredValue")) {
            throw new TypeError("expectedStoredValue is required when expectedStoredValueExists is true.");
          }
          body.expectedStoredValue = options.expectedStoredValue;
        }
      }
      return (await request(`/sdr/values/${encodeURIComponent(key)}`, {
        method: "DELETE", ...(Object.keys(body).length ? { body: JSON.stringify(body) } : {})
      })).value;
    }
  });
}
