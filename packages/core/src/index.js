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
  if (definition.type === "object" && !matchesType(definition.default, "object")) {
    throw new TypeError(`Default for "${key}" must be a plain object.`);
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
  if (definition.public !== undefined && typeof definition.public !== "boolean") {
    throw new TypeError(`public for "${key}" must be a boolean.`);
  }
  if (definition.maxLength !== undefined &&
      (!Number.isInteger(definition.maxLength) || definition.maxLength < 0)) {
    throw new TypeError(`maxLength for "${key}" must be a non-negative integer.`);
  }
  if (definition.maxLength !== undefined && definition.type !== "string") {
    throw new TypeError(`maxLength for "${key}" is only supported for string values.`);
  }
  if (definition.type === "string" && definition.maxLength !== undefined &&
      definition.default.length > definition.maxLength) {
    throw new TypeError(`Default for "${key}" exceeds maxLength.`);
  }
  if (definition.validate !== undefined && typeof definition.validate !== "function") {
    throw new TypeError(`validate for "${key}" must be a function.`);
  }
  if (definition.editor !== undefined) {
    const supported = definition.editor === "textarea" && definition.type === "string" ||
      definition.editor === "products" && definition.type === "array";
    if (!supported) {
      throw new TypeError(`editor for "${key}" is not supported for type "${definition.type}".`);
    }
  }
  if (definition.rows !== undefined &&
      (definition.editor !== "textarea" || !Number.isInteger(definition.rows) ||
       definition.rows < 2 || definition.rows > 20)) {
    throw new TypeError(`rows for "${key}" requires the textarea editor and must be an integer from 2 to 20.`);
  }
}

function isPlainJsonObject(value, root = true, ancestors = new WeakSet(), depth = 0) {
  if (value === null || typeof value !== "object" || depth > 100) return false;
  if (root && Array.isArray(value)) return false;
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  // Sparse arrays serialize holes as null, silently changing the supplied value.
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, String(index))) return false;
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    if (Array.isArray(value) && key === "length") continue;
    if (Array.isArray(value) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    // JSON serialization must never execute getters or silently drop properties.
    if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
      return false;
    }
    const child = descriptor.value;
    if (child === null || typeof child === "string" || typeof child === "boolean") continue;
    if (typeof child === "number" && Number.isFinite(child)) continue;
    if (typeof child !== "object" || !isPlainJsonObject(child, false, ancestors, depth + 1)) return false;
  }
  ancestors.delete(value);
  return true;
}

function matchesType(value, type) {
  if (value === null) return false;
  if (type === "array") {
    // Arrays are JSON data too: reject holes, accessors, cycles, and lossy values.
    try {
      return Array.isArray(value) && isPlainJsonObject(value, false);
    } catch {
      return false;
    }
  }
  if (type === "object") {
    // Proxies can throw from reflection traps; malformed input must fail validation,
    // not leak an implementation-specific exception from the validator.
    try {
      return isPlainJsonObject(value);
    } catch {
      return false;
    }
  }
  if (typeof value !== type) return false;
  if (type === "number") return Number.isFinite(value) && !Object.is(value, -0);
  return true;
}

/**
 * Creates a schema-controlled SDR registry.
 * Adapter contract: get(key), set(key, value); optional delete(key),
 * subscribe(listener), and publish(event) for cross-instance change propagation.
 */
export function createSdr({ schema, adapter }) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("schema must be an object keyed by managed value name.");
  }
  if (!adapter || typeof adapter.get !== "function" || typeof adapter.set !== "function") {
    throw new TypeError("adapter must implement get(key) and set(key, value).");
  }

  const definitions = new Map();
  for (const [key, definition] of Object.entries(schema)) {
    validateDefinition(key, definition);
    const snapshot = { ...definition, default: clone(definition.default) };
    if (typeof snapshot.validate === "function") {
      const result = snapshot.validate(clone(snapshot.default));
      if (result !== true) {
        throw new TypeError(typeof result === "string"
          ? result
          : `Default for "${key}" failed validation.`);
      }
    }
    // Snapshot and freeze definitions so later caller mutations cannot alter
    // the registry's schema, defaults, or access policy.
    definitions.set(key, Object.freeze(snapshot));
  }
  const listeners = new Set();
  let unsubscribeAdapter;
  const instanceId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

  function notify(event) {
    // Snapshot the subscriber set so mutations during delivery affect only future events.
    for (const listener of [...listeners]) {
      try { listener(clone(event)); } catch { /* Listener failures do not undo persistence. */ }
    }
  }

  async function publish(event) {
    if (typeof adapter.publish === "function") {
      await adapter.publish({ ...clone(event), source: instanceId });
    }
  }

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

  async function getStoredValue(key) {
    definitionFor(key);
    return clone(await adapter.get(key));
  }

  async function value(key) {
    const definition = definitionFor(key);
    const stored = await adapter.get(key);
    return stored === undefined ? clone(definition.default) : validateValue(key, stored);
  }

  async function setValue(key, nextValue, options = {}) {
    const safeValue = validateValue(key, nextValue);
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("setValue options must be an object.");
    }
    if (Object.hasOwn(options, "expectedStoredValue")) {
      if (typeof adapter.compareAndSet !== "function") {
        throw new Error("The configured adapter does not support atomic compareAndSet.");
      }
      const changed = await adapter.compareAndSet(
        key,
        clone(options.expectedStoredValue),
        clone(safeValue)
      );
      if (changed !== true) {
        const error = new Error(`Concurrent modification detected for "${key}".`);
        error.code = "SDR_CONFLICT";
        throw error;
      }
    } else {
      await adapter.set(key, clone(safeValue));
    }
    const event = { key, value: clone(safeValue) };
    notify(event);
    await publish(event);
    return clone(safeValue);
  }

  async function values() {
    const result = {};
    for (const key of definitions.keys()) result[key] = await value(key);
    return result;
  }

  async function deleteOverride(key, options = {}) {
    const definition = definitionFor(key);
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("deleteOverride options must be an object.");
    }
    if (!Object.hasOwn(options, "expectedStoredValue") && typeof adapter.delete !== "function") {
      throw new Error("The configured adapter does not support deleting overrides.");
    }
    if (Object.hasOwn(options, "expectedStoredValue")) {
      if (typeof adapter.compareAndDelete !== "function") {
        throw new Error("The configured adapter does not support atomic compareAndDelete.");
      }
      const deleted = await adapter.compareAndDelete(key, clone(options.expectedStoredValue));
      if (deleted !== true) {
        const error = new Error(`Concurrent modification detected for "${key}".`);
        error.code = "SDR_CONFLICT";
        throw error;
      }
    } else {
      await adapter.delete(key);
    }
    const restored = clone(definition.default);
    const event = { key, value: clone(restored), reset: true };
    notify(event);
    await publish(event);
    return restored;
  }

  function subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function.");
    listeners.add(listener);

    // One upstream subscription per registry prevents duplicate remote delivery.
    if (listeners.size === 1 && typeof adapter.subscribe === "function") {
      try {
        unsubscribeAdapter = adapter.subscribe((event) => {
          if (!event || event.source === instanceId || typeof event.key !== "string") return;
          try {
            const safeEvent = {
              key: event.key,
              value: validateValue(event.key, event.value),
              ...(event.reset === true ? { reset: true } : {})
            };
            notify(safeEvent);
          } catch { /* Ignore malformed or schema-incompatible remote events. */ }
        });
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0 && typeof unsubscribeAdapter === "function") {
        const unsubscribe = unsubscribeAdapter;
        unsubscribeAdapter = undefined;
        unsubscribe();
      }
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

  return Object.freeze({ getStoredValue, value, setValue, values, publicValues, deleteOverride, subscribe, getSchema });
}
