import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { createRedisStorage } from "../src/index.js";
import { createRedisTransport } from "../../redis-transport/src/index.js";

const redisUrl = process.env.SDR_REDIS_URL;

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) {
        return reject(new Error("Timed out waiting for Redis reconnect reconciliation."));
      }
      setTimeout(check, 20);
    };
    check();
  });
}

test("real Redis reconnect hook can reconcile values written during disconnection", {
  skip: !redisUrl && "Set SDR_REDIS_URL to run the real Redis reconnect integration test."
}, async () => {
  const publisher = createClient({ url: redisUrl });
  const subscriber = publisher.duplicate();
  const clients = [publisher, subscriber];
  const prefix = `sdr:reconnect-test:${process.pid}:${Date.now()}:`;
  const key = "store.title";
  const storage = createRedisStorage({ client: publisher, prefix });
  let reconciledValue;
  const transport = createRedisTransport({
    publisher,
    subscriber,
    channel: `${prefix}events`,
    onReconnect: async () => {
      reconciledValue = await storage.get(key);
    }
  });
  let unsubscribe;

  try {
    await Promise.all(clients.map((client) => client.connect()));
    unsubscribe = transport.subscribe(() => {});

    // The clients are connected before subscribe(), so the next ready event
    // must represent a reconnect rather than the initial connection.
    await subscriber.disconnect();
    await storage.set(key, "Written while subscriber was offline");
    await subscriber.connect();

    await waitFor(() => reconciledValue !== undefined);
    assert.equal(reconciledValue, "Written while subscriber was offline");
  } finally {
    unsubscribe?.();
    await Promise.all(clients.map(async (client) => {
      if (client.isOpen) await client.quit();
    }));
    const cleanup = createClient({ url: redisUrl });
    await cleanup.connect();
    try {
      for await (const storedKey of cleanup.scanIterator({
        MATCH: `${prefix}*`,
        COUNT: 100
      })) {
        await cleanup.del(storedKey);
      }
    } finally {
      await cleanup.quit();
    }
  }
});
