/**
 * Creates a Redis Pub/Sub transport compatible with @sdr/core/shared-adapter.
 *
 * Pass connected node-redis v4+ publisher/subscriber clients. The caller
 * owns their connection lifecycle. Redis Pub/Sub transports events only; it
 * does not persist SDR values or replay messages missed while disconnected.
 */
export function createRedisTransport({
  publisher,
  subscriber,
  channel = "sdr:changes",
  onError = () => {},
  onReconnect = () => {}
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
  if (typeof onReconnect !== "function") throw new TypeError("onReconnect must be a function.");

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
      // If created while already connected, the next ready event is a reconnect.
      let hasBeenReady = subscriber.isReady === true;
      const reportError = (error) => {
        try { onError(error); } catch { /* Error hooks cannot break Redis delivery. */ }
      };
      const handleReady = () => {
        if (!active) return;
        if (!hasBeenReady) {
          hasBeenReady = true;
          return;
        }
        try {
          const result = onReconnect();
          Promise.resolve(result).catch(reportError);
        } catch (error) {
          reportError(error);
        }
      };
      const handler = (message) => {
        if (!active || typeof message !== "string") return;
        let event;
        try {
          event = JSON.parse(message);
        } catch (error) {
          reportError(error);
          return;
        }
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        try {
          listener(structuredClone(event));
        } catch (error) {
          reportError(error);
        }
      };

      if (typeof subscriber.on === "function") subscriber.on("ready", handleReady);
      // Serialize setup and teardown so an immediate unsubscribe cannot race
      // ahead of a pending subscribe and leave a live Redis listener behind.
      const subscribePromise = Promise.resolve()
        .then(() => subscriber.subscribe(channel, handler))
        .catch((error) => {
          if (active) reportError(error);
        });

      return () => {
        if (!active) return;
        active = false;
        if (typeof subscriber.off === "function") subscriber.off("ready", handleReady);
        else if (typeof subscriber.removeListener === "function") {
          subscriber.removeListener("ready", handleReady);
        }
        subscribePromise
          .then(() => subscriber.unsubscribe(channel, handler))
          .catch(reportError);
      };
    }
  };

  return Object.freeze(transport);
}
