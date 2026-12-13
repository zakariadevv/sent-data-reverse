/**
 * Creates a Redis Pub/Sub transport compatible with @sdr/core/shared-adapter.
 *
 * Pass connected node-redis v4+ publisher and subscriber clients. The caller
 * owns their connection lifecycle. Redis Pub/Sub transports events only; it
 * does not persist SDR values.
 */
export function createRedisTransport({
  publisher,
  subscriber,
  channel = "sdr:changes",
  onError = () => {}
}) {
  if (!publisher || typeof publisher.publish !== "function") {
    throw new TypeError("publisher must be a connected Redis client with publish().");
  }
  if (!subscriber || typeof subscriber.subscribe !== "function" ||
      typeof subscriber.unsubscribe !== "function") {
    throw new TypeError("subscriber must be a Redis client with subscribe() and unsubscribe().");
  }
  if (typeof channel !== "string" || channel.length === 0 || channel.length > 256) {
    throw new TypeError("channel must be a non-empty string up to 256 characters.");
  }
  if (typeof onError !== "function") throw new TypeError("onError must be a function.");

  const transport = {
    async publish(event) {
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("event must be an object.");
      }
      await publisher.publish(channel, JSON.stringify(event));
    },

    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("listener must be a function.");

      let active = true;
      const handler = (message) => {
        if (!active || typeof message !== "string") return;
        let event;
        try {
          event = JSON.parse(message);
        } catch (error) {
          try { onError(error); } catch { /* Error hooks cannot break Redis delivery. */ }
          return;
        }
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        try {
          listener(structuredClone(event));
        } catch (error) {
          try { onError(error); } catch { /* Error hooks cannot break Redis delivery. */ }
        }
      };

      Promise.resolve(subscriber.subscribe(channel, handler)).catch((error) => {
        if (active) {
          try { onError(error); } catch { /* Error hooks cannot break subscription setup. */ }
        }
      });

      return () => {
        if (!active) return;
        active = false;
        Promise.resolve(subscriber.unsubscribe(channel, handler)).catch((error) => {
          try { onError(error); } catch { /* Error hooks cannot break cleanup. */ }
        });
      };
    }
  };

  return Object.freeze(transport);
}
