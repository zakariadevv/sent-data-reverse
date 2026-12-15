# @sdr/redis-storage

Optional Redis-backed storage for SDR using a connected node-redis v4+ client.

## Install

```sh
npm install @sdr/redis-storage redis
```

## Basic usage

```js
import { createClient } from "redis";
import { createRedisStorage } from "@sdr/redis-storage";

const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

const storage = createRedisStorage({ client, prefix: "my-site:sdr:" });
await storage.set("site.title", "Welcome");
console.log(await storage.get("site.title"));
await storage.delete("site.title");
```

The adapter accepts only lossless JSON data (plain objects and dense arrays, finite non-negative-zero numbers, and no accessors, cycles, or unsupported values). It does not invoke inherited `toJSON` hooks. The application owns Redis connection lifecycle, persistence, backups, access control, and network security.

## Atomic conditional updates

The adapter exposes `compareAndSet(key, expectedStoredValue, nextValue)` and `compareAndDelete(key, expectedStoredValue)`. Both use Redis Lua scripts so checking the expected current value and writing or deleting happen atomically on the Redis server. For resets, passing `undefined` as the expected value asserts that no override exists and leaves the key absent.

```js
const previous = await sdr.getStoredValue("site.title");

try {
  await sdr.setValue("site.title", "New title", {
    expectedStoredValue: previous
  });
} catch (error) {
  if (error.code === "SDR_CONFLICT") {
    // Another writer changed the stored value; reload and let the user decide.
  } else {
    throw error;
  }
}
```

Use `getStoredValue(key)` to read the raw stored override. It returns `undefined` when no override exists (even when the schema supplies a default). Pass that exact value as `expectedStoredValue`. Conditional writes fail with `SDR_CONFLICT` when the stored value has changed. Adapters without an atomic `compareAndSet` method reject conditional writes, and adapters without an atomic `compareAndDelete` method reject conditional resets rather than silently performing an unsafe read-then-write.

Normal `setValue(key, value)` calls remain unconditional for backward compatibility. The file adapter does not currently provide cross-process atomic compare-and-set, so conditional writes are supported only by adapters that explicitly implement the atomic contract.

## Redis client requirements

The standard methods require `get`, `set`, and `del`. Atomic conditional writes and resets additionally require node-redis `eval` support. The package does not create or close clients and does not configure Redis persistence.
