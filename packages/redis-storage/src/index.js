

function serializeJsonValue(value, ancestors = new WeakSet(), depth = 0) {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError("Redis storage values must be lossless JSON data.");
    }
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || depth > 100 || ancestors.has(value)) {
    throw new TypeError("Redis storage values must be lossless JSON data.");
  }

  try {
    const isArray = Array.isArray(value);
    if (isArray) {
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, String(index))) {
          throw new TypeError("Redis storage values must be lossless JSON data.");
        }
      }
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("Redis storage values must be lossless JSON data.");
      }
    }

    ancestors.add(value);
    const keys = Reflect.ownKeys(value);
    const entries = [];
    for (const key of keys) {
      if (typeof key !== "string") {
        throw new TypeError("Redis storage values must be lossless JSON data.");
      }
      if (isArray && key === "length") continue;
      if (isArray && (!Number.isSafeInteger(Number(key)) || Number(key) < 0 ||
          String(Number(key)) !== key || Number(key) >= value.length)) {
        throw new TypeError("Redis storage values must be lossless JSON data.");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
        throw new TypeError("Redis storage values must be lossless JSON data.");
      }
      entries.push([key, descriptor.value]);
    }
    const serialized = isArray
      ? `[${entries.map(([, item]) => serializeJsonValue(item, ancestors, depth + 1)).join(",")}]`
      : `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${serializeJsonValue(item, ancestors, depth + 1)}`).join(",")}}`;
    ancestors.delete(value);
    return serialized;
  } catch (error) {
    if (error instanceof TypeError && error.message === "Redis storage values must be lossless JSON data.") throw error;
    throw new TypeError("Redis storage values must be lossless JSON data.", { cause: error });
  }
}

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
      const serialized = serializeJsonValue(value);
      await client.set(redisKey(key), serialized);
    },

    async compareAndSet(key, expectedValue, nextValue) {
      if (typeof client.eval !== "function") {
        throw new Error("Redis client must implement eval() for atomic compareAndSet.");
      }
      const expectedExists = expectedValue === undefined ? "0" : "1";
      const expectedSerialized = expectedExists === "0" ? "" : serializeJsonValue(expectedValue);
      const nextSerialized = serializeJsonValue(nextValue);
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
      const expectedSerialized = expectedExists === "0" ? "" : serializeJsonValue(expectedValue);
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
