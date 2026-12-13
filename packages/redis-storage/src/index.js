/**
 * Creates a durable-value storage adapter using a connected node-redis v4+ client.
 * The caller owns the Redis connection lifecycle and persistence configuration.
 */
export function createRedisStorage({ client, prefix = "sdr:data:" } = {}) {
  if (!client || typeof client.get !== "function" ||
      typeof client.set !== "function" || typeof client.del !== "function") {
    throw new TypeError("client must implement Redis get(key), set(key, value), and del(key).");
  }
  if (typeof prefix !== "string") {
    throw new TypeError("prefix must be a string.");
  }

  const redisKey = (key) => {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("key must be a non-empty string.");
    }
    return `${prefix}${encodeURIComponent(key)}`;
  };

  return Object.freeze({
    async get(key) {
      const raw = await client.get(redisKey(key));
      if (raw === null || raw === undefined) return undefined;
      if (typeof raw !== "string") {
        throw new TypeError("Redis storage expected a string value.");
      }
      try {
        return JSON.parse(raw);
      } catch (error) {
        throw new Error(`Stored Redis value for "${key}" is not valid JSON.`, { cause: error });
      }
    },

    async set(key, value) {
      let serialized;
      try {
        serialized = JSON.stringify(value);
      } catch (error) {
        throw new TypeError("Redis storage values must be JSON-serializable.", { cause: error });
      }
      if (serialized === undefined) {
        throw new TypeError("Redis storage values must be JSON-serializable.");
      }
      await client.set(redisKey(key), serialized);
    },

    async delete(key) {
      await client.del(redisKey(key));
    }
  });
}
