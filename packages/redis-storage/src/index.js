
const COMPARE_AND_DELETE_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if ARGV[1] == "0" then
  if current then return 0 end
  return 1
end
if current ~= ARGV[2] then return 0 end
redis.call("DEL", KEYS[1])
return 1
`;

const COMPARE_AND_SET_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if ARGV[1] == "0" then
  if current then return 0 end
else
  if current ~= ARGV[2] then return 0 end
end
redis.call("SET", KEYS[1], ARGV[3])
return 1
`;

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

    async compareAndSet(key, expectedValue, nextValue) {
      if (typeof client.eval !== "function") {
        throw new Error("Redis client must implement eval() for atomic compareAndSet.");
      }
      const expectedExists = expectedValue === undefined ? "0" : "1";
      const expectedSerialized = expectedExists === "0" ? "" : JSON.stringify(expectedValue);
      const nextSerialized = JSON.stringify(nextValue);
      if (nextSerialized === undefined || (expectedExists === "1" && expectedSerialized === undefined)) {
        throw new TypeError("Redis compareAndSet values must be JSON-serializable.");
      }
      const result = await client.eval(COMPARE_AND_SET_SCRIPT, {
        keys: [redisKey(key)],
        arguments: [expectedExists, expectedSerialized, nextSerialized]
      });
      return Number(result) === 1;
    },

    async compareAndDelete(key, expectedValue) {
      if (typeof client.eval !== "function") {
        throw new Error("Redis client must implement eval() for atomic compareAndDelete.");
      }
      const expectedExists = expectedValue === undefined ? "0" : "1";
      const expectedSerialized = expectedExists === "0" ? "" : JSON.stringify(expectedValue);
      if (expectedExists === "1" && expectedSerialized === undefined) {
        throw new TypeError("Redis compareAndDelete value must be JSON-serializable.");
      }
      const result = await client.eval(COMPARE_AND_DELETE_SCRIPT, {
        keys: [redisKey(key)],
        arguments: [expectedExists, expectedSerialized]
      });
      return Number(result) === 1;
    },

    async delete(key) {
      await client.del(redisKey(key));
    }
  });
}
