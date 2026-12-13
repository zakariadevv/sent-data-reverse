const SUPPORTED_TYPES = new Set(["string", "number", "boolean", "object", "array"]);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function validateDefinition(key, definition) {
  if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(key)) {
    throw new TypeError("Schema keys must be 1-128 safe characters.");
  }
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new TypeError(`Schema definition for "${key}" must be an object.`);
  }
  if (!SUPPORTED_TYPES.has(definition.type)) {
    throw new TypeError(`Unsupported type for "${key}".`);
  }
  if (!matchesType(definition.default, definition.type)) {
    throw new TypeError(`Default for "${key}" must match type "${definition.type}".`);
  }
  if (definition.type === "number" && !Number.isFinite(definition.default)) {
    throw new TypeError(`Default for "${key}" must be finite.`);
  }
  if (definition.type === "array" && !Array.isArray(definition.default)) {
    throw new TypeError(`Default for "${key}" must be an array.`);
  }
  if (definition.type === "object" && (definition.default === null || Array.isArray(definition.default))) {
    throw new TypeError(`Default for "${key}" must be a plain object.`);
  }
  if (definition.public !== undefined && typeof definition.public !== "boolean") {
    throw new TypeError(`public for "${key}" must be a boolean.`);
  }
  if (definition.maxLength !== undefined &&
      (!Number.isInteger(definition.maxLength) || definition.maxLength < 0)) {
    throw new TypeError(`maxLength for "${key}" must be a non-negative integer.`);
  }
  if (definition.type === "string" && definition.maxLength !== undefined &&
      definition.default.length > definition.maxLength) {
    throw new TypeError(`Default for "${key}" exceeds maxLength.`);
  }
}

function matchesType(value, type) {
  if (value === null) return false;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return typeof value === "object" && !Array.isArray(value);
  if (typeof value !== type) return false;
  if (type === "number") return Number.isFinite(value);
  return true;
}

/**
 * Creates a schema-controlled SDR registry.
 * Adapter contract: get(key), set(key, value); optional delete(key),\n * subscribe(listener), and publish(event) for cross-instance change propagation.
 */
export function createSdr({ schema, adapter }) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("schema must be an object keyed by managed value name.");
  }
  if (!adapter || typeof adapter.get !== "function" || typeof adapter.set !== "function") {
    throw new TypeError("adapter must implement get(key) and set(key, value).");
  }

  const definitions = new Map(Object.entries(schema));
  for (const [key, definition] of definitions) validateDefinition(key, definition);
  const listeners = new Set();\n  const instanceId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;\n\n  function notify(event) {\n    for (const listener of listeners) {\n      try { listener(clone(event)); } catch { /* Listener failures do not undo persistence. */ }\n    }\n  }\n\n  async function publish(event) {\n    if (typeof adapter.publish === "function") {\n      await adapter.publish({ ...clone(event), source: instanceId });\n    }\n  }

  function definitionFor(key) {
    const definition = definitions.get(key);
    if (!definition) throw new RangeError(`Unknown managed key: ${key}`);
    return definition;
  }

  function validateValue(key, value) {
    const definition = definitionFor(key);
    if (!matchesType(value, definition.type)) {
      throw new TypeError(`Value for "${key}" must be of type "${definition.type}".`);
    }
    if (definition.type === "string" && definition.maxLength !== undefined &&
        value.length > definition.maxLength) {
      throw new RangeError(`Value for "${key}" exceeds maxLength.`);
    }
    if (typeof definition.validate === "function") {
      const result = definition.validate(clone(value));
      if (result !== true) throw new TypeError(typeof result === "string" ? result : `Value for "${key}" failed validation.`);
    }
    return clone(value);
  }

  async function value(key) {
    const definition = definitionFor(key);
    const stored = await adapter.get(key);
    return clone(stored === undefined ? definition.default : stored);
  }

  async function setValue(key, nextValue) {
    const safeValue = validateValue(key, nextValue);
    await adapter.set(key, clone(safeValue));
    for (const listener of listeners) {
      try { listener({ key, value: clone(safeValue) }); } catch { /* Listener failures do not undo persistence. */ }
    }
    return clone(safeValue);
  }

  async function values() {
    const result = {};
    for (const key of definitions.keys()) result[key] = await value(key);
    return result;
  }

  async function deleteOverride(key) {
    const definition = definitionFor(key);
    if (typeof adapter.delete !== "function") {
      throw new Error("The configured adapter does not support deleting overrides.");
    }
    await adapter.delete(key);
    const restored = clone(definition.default);
    for (const listener of listeners) {
      try { listener({ key, value: clone(restored), reset: true }); } catch { /* Ignore listener failures. */ }
    }
    return restored;
  }

  function subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function.");
    listeners.add(listener);
    const unsubscribeAdapter = adapter.subscribe?.((event) => {\n      if (!event || event.source === instanceId || typeof event.key !== "string") return;\n      try {\n        const safeEvent = {\n          key: event.key,\n          value: validateValue(event.key, event.value),\n          ...(event.reset === true ? { reset: true } : {})\n        };\n        notify(safeEvent);\n      } catch { /* Ignore malformed or schema-incompatible remote events. */ }\n    });
    return () => {
      listeners.delete(listener);
      if (typeof unsubscribeAdapter === "function") unsubscribeAdapter();
    };
  }

  async function publicValues() {
    const result = {};
    for (const [key, definition] of definitions) {
      if (definition.public === true) result[key] = await value(key);
    }
    return result;
  }

  function getSchema() {
    return Object.fromEntries([...definitions].map(([key, definition]) => {
      const { validate, ...publicDefinition } = definition;
      return [key, clone(publicDefinition)];
    }));
  }

  return Object.freeze({ value, setValue, values, publicValues, deleteOverride, subscribe, getSchema });
}
