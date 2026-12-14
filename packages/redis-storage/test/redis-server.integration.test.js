import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { createSdr } from "../../core/src/index.js";
import { createSharedAdapter } from "../../core/src/shared-adapter.js";
import { createRedisStorage } from "../src/index.js";
import { createRedisTransport } from "../../redis-transport/src/index.js";

const redisUrl = process.env.SDR_REDIS_URL;

test("two SDR instances share values and notifications through a real Redis server", {
  skip: !redisUrl && "Set SDR_REDIS_URL to run the real Redis integration test."
}, async () => {
  const publisherA = createClient({ url: redisUrl });
  const subscriberA = publisherA.duplicate();
  const publisherB = createClient({ url: redisUrl });
  const subscriberB = publisherB.duplicate();
  const clients = [publisherA, subscriberA, publisherB, subscriberB];
  const prefix = `sdr:test:${process.pid}:${Date.now()}:`;
  const channel = `${prefix}events`;
  const schema = {
    "store.title": { type: "string", default: "Default", public: true },
    "store.secret": { type: "string", default: "private" }
  };

  const makeInstance = (publisher, subscriber) => createSdr({
    schema,
    adapter: createSharedAdapter({
      storage: createRedisStorage({ client: publisher, prefix }),
      transport: createRedisTransport({ publisher, subscriber, channel })
    })
  });

  let unsubscribe;
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const first = makeInstance(publisherA, subscriberA);
    const second = makeInstance(publisherB, subscriberB);
    const received = [];
    let resolveNotification;
    const notification = new Promise((resolve) => {
      resolveNotification = resolve;
    });
    unsubscribe = second.subscribe((event) => {
      received.push(event);
      resolveNotification(event);
    });

    // Wait for Redis itself to confirm the subscription instead of relying
    // on a timing-sensitive fixed delay.
    const deadline = Date.now() + 3000;
    let subscriberCount = 0;
    while (Date.now() < deadline) {
      const subscriptions = await publisherA.pubSubNumSub(channel);
      subscriberCount = subscriptions[channel] ?? 0;
      if (subscriberCount >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(subscriberCount, 1, "second SDR instance must be subscribed before publishing");
    await first.setValue("store.title", "Changed through Redis");

    // Redis Pub/Sub delivery is asynchronous even after the write completes.
    // Wait for the actual message rather than asserting against an immediate snapshot.
    await Promise.race([
      notification,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("Timed out waiting for the Redis change notification.")),
        3000
      ))
    ]);
    assert.equal(await second.value("store.title"), "Changed through Redis");
    assert.deepEqual(received, [
      { key: "store.title", value: "Changed through Redis" }
    ]);
    assert.deepEqual(await second.publicValues(), {
      "store.title": "Changed through Redis"
    });
  } finally {
    unsubscribe?.();
    await Promise.all(clients.map(async (client) => {
      if (client.isOpen) await client.quit();
    }));
    // Remove keys created by this isolated test run.
    const cleanup = createClient({ url: redisUrl });
    await cleanup.connect();
    try {
      for await (const key of cleanup.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
        await cleanup.del(key);
      }
    } finally {
      await cleanup.quit();
    }
  }
});

test("real Redis compareAndSet allows only one writer with the same expected value", {
  skip: !redisUrl && "Set SDR_REDIS_URL to run the real Redis integration test."
}, async () => {
  const firstClient = createClient({ url: redisUrl });
  const secondClient = firstClient.duplicate();
  const clients = [firstClient, secondClient];
  const prefix = `sdr:cas-test:${process.pid}:${Date.now()}:`;
  const firstStorage = createRedisStorage({ client: firstClient, prefix });
  const secondStorage = createRedisStorage({ client: secondClient, prefix });

  try {
    await Promise.all(clients.map((client) => client.connect()));
    const results = await Promise.all([
      firstStorage.compareAndSet("site.title", undefined, "Writer A"),
      secondStorage.compareAndSet("site.title", undefined, "Writer B")
    ]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.ok(["Writer A", "Writer B"].includes(await firstStorage.get("site.title")));
  } finally {
    await Promise.all(clients.map(async (client) => {
      if (client.isOpen) await client.quit();
    }));
    const cleanup = createClient({ url: redisUrl });
    await cleanup.connect();
    try {
      for await (const key of cleanup.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
        await cleanup.del(key);
      }
    } finally {
      await cleanup.quit();
    }
  }
});
