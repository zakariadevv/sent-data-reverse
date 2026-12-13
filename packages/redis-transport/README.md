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
      channel: "my-app:sdr:changes"
    })
  })
});

// Close both Redis clients during application shutdown.
await Promise.all([publisher.quit(), subscriber.quit()]);
```

The caller must connect and close both clients. The publisher and subscriber should be separate Redis connections. The storage implementation remains responsible for durable reads and writes; Redis Pub/Sub carries change notifications only.

## Delivery considerations

Redis Pub/Sub is transient messaging, not a durable event log. A subscriber that is disconnected can miss messages published during that gap. Use an appropriate durable messaging design or reconciliation strategy if missed notifications are unacceptable. SDR's storage remains the source of truth; reconnecting instances should reload current values from shared storage as appropriate.

The optional `onError(error)` callback receives malformed-message parsing errors, listener errors, and asynchronous subscription/unsubscription failures. Do not log message contents if managed values may contain sensitive data.
