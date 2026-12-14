/**
 * Adds provider-neutral pub/sub propagation to a storage adapter.
 *
 * The transport must implement publish(event) and subscribe(listener).
 * This helper does not provide storage durability or broker guarantees.
 */
export function createSharedAdapter({ storage, transport }) {
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    throw new TypeError("storage must implement get(key) and set(key, value).");
  }
  if (!transport || typeof transport.publish !== "function" ||
      typeof transport.subscribe !== "function") {
    throw new TypeError("transport must implement publish(event) and subscribe(listener).");
  }

  const adapter = {
    get(key) {
      return storage.get(key);
    },
    set(key, value) {
      return storage.set(key, value);
    },
    async publish(event) {
      await transport.publish(structuredClone(event));
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("listener must be a function.");
      const unsubscribe = transport.subscribe((event) => {
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        try {
          listener(structuredClone(event));
        } catch {
          // A faulty consumer must not interrupt delivery to other consumers.
        }
      });
      return typeof unsubscribe === "function" ? unsubscribe : undefined;
    }
  };

  if (typeof storage.delete === "function") {
    adapter.delete = (key) => storage.delete(key);
  }
  if (typeof storage.compareAndSet === "function") {
    adapter.compareAndSet = (key, expectedValue, nextValue) =>
      storage.compareAndSet(key, expectedValue, nextValue);
  }
  if (typeof storage.compareAndDelete === "function") {
    adapter.compareAndDelete = (key, expectedValue) =>
      storage.compareAndDelete(key, expectedValue);
  }

  return Object.freeze(adapter);
}
