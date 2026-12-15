# @sdr/redis-transport

Optional Redis Pub/Sub transport for SDR shared adapters. This package does not add Redis to the SDR core and does not provide persistent storage.

## Install

Install this package and the official `redis` client in the server application:

```sh
npm install @sdr/redis-transport redis
```

## Use with shared storage

```js
import { createClient } from "redis";
import { createSdr } from "@sdr/core";
import { createSharedAdapter } from "@sdr/core/shared-adapter";
import { createRedisTransport } from "@sdr/redis-transport";

const publisher = createClient({ url: process.env.REDIS_URL });
const subscriber = publisher.duplicate();

await Promise.all([publisher.connect(), subscriber.connect()]);

const sdr = createSdr({
  schema,
  adapter: createSharedAdapter({
    // Use a durable shared database/storage implementation here.
    storage: createYourSharedStorage(),
    transport: createRedisTransport({
      publisher,
      subscriber,
      channel: "my-app:sdr:changes",
      onReconnect: async () => {
        // Re-read authoritative shared values and refresh your application cache/UI.
        await reloadManagedValuesFromSdrStorage();
      }
    })
  })
});

// Close both Redis clients during application shutdown.
await Promise.all([publisher.quit(), subscriber.quit()]);
```

Published events must be plain, lossless JSON objects: dense arrays, finite numbers other than negative zero, and no accessors, cycles, symbols, or unsupported object types. Serialization does not invoke `toJSON` hooks. Invalid events are rejected before Redis is called. The caller must connect and close both clients. The publisher and subscriber should be separate Redis connections. The storage implementation remains responsible for durable reads and writes; Redis Pub/Sub carries change notifications only.

## Delivery and reconnect considerations

Redis Pub/Sub is transient messaging, not a durable event log. A subscriber that is disconnected can miss messages published during that gap. Node-redis automatically manages its subscription across normal reconnects, but it cannot replay messages published while disconnected.

The optional `onReconnect()` hook runs when the subscriber emits `ready` again after its initial ready state. Use it to reload current values from authoritative shared storage and reconcile any application cache or connected clients. It does not replay the missed events or automatically mutate SDR state. If you need guaranteed event delivery, use a durable messaging design such as Redis Streams with an appropriate consumer strategy.

The optional `onError(error)` callback receives malformed-message parsing errors, listener errors, and asynchronous subscription/unsubscription or reconnect-hook failures. Do not log message contents if managed values may contain sensitive data.
