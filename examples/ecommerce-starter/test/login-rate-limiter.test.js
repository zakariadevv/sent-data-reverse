import test from "node:test";
import assert from "node:assert/strict";
import { createLoginRateLimiter } from "../login-rate-limiter.js";

test("tracks failures up to the configured per-key limit", () => {
  let time = 100;
  const limiter = createLoginRateLimiter({
    windowMs: 1_000,
    maxAttempts: 2,
    maxTrackedAddresses: 10,
    now: () => time
  });
  const first = limiter.getState("client-a");
  limiter.recordFailure(first.state);
  assert.equal(limiter.getState("client-a").state.count, 1);
  limiter.recordFailure(first.state);
  assert.equal(limiter.getState("client-a").state.count, 2);
  assert.throws(() => limiter.recordFailure(first.state), /valid active attempt state/);
});

test("bounds tracked keys and admits a new key after an expired bucket is reclaimed", () => {
  let time = 100;
  const limiter = createLoginRateLimiter({
    windowMs: 500,
    maxAttempts: 5,
    maxTrackedAddresses: 1,
    now: () => time
  });
  const first = limiter.getState("client-a");
  assert.ok(first.state);
  limiter.recordFailure(first.state);

  const blocked = limiter.getState("client-b");
  assert.equal(blocked.state, null);
  assert.equal(blocked.resetAt, 600);

  time = 601;
  const admitted = limiter.getState("client-b");
  assert.ok(admitted.state);
  assert.equal(admitted.state.count, 0);
  assert.equal(admitted.resetAt, 1_101);
});

test("clearing a key releases its tracked bucket immediately", () => {
  const limiter = createLoginRateLimiter({
    windowMs: 1_000,
    maxAttempts: 5,
    maxTrackedAddresses: 1,
    now: () => 10
  });
  limiter.getState("client-a");
  limiter.clear("client-a");
  assert.ok(limiter.getState("client-b").state);
});

test("validates limiter configuration and keys", () => {
  assert.throws(() => createLoginRateLimiter({
    windowMs: 0, maxAttempts: 5, maxTrackedAddresses: 1
  }), /windowMs/);
  const limiter = createLoginRateLimiter({
    windowMs: 1, maxAttempts: 1, maxTrackedAddresses: 1
  });
  assert.throws(() => limiter.getState(""), /key/);
});

test("rejects expired, cleared, and forged attempt states", () => {
  let time = 100;
  const limiter = createLoginRateLimiter({
    windowMs: 100,
    maxAttempts: 3,
    maxTrackedAddresses: 2,
    now: () => time
  });

  const expired = limiter.getState("client-a").state;
  time = 200;
  assert.throws(() => limiter.recordFailure(expired), /valid active attempt state/);

  time = 300;
  const cleared = limiter.getState("client-a").state;
  limiter.clear("client-a");
  assert.throws(() => limiter.recordFailure(cleared), /valid active attempt state/);

  assert.throws(() => limiter.recordFailure({ count: 0, resetAt: 1_000 }), /valid active attempt state/);
});


test("rejects invalid clocks and timestamp overflow without tracking a bucket", () => {
  for (const now of [() => NaN, () => Infinity, () => 1.5, () => "100"]) {
    const limiter = createLoginRateLimiter({
      windowMs: 10,
      maxAttempts: 2,
      maxTrackedAddresses: 1,
      now
    });
    assert.throws(() => limiter.getState("client-a"), /safe integer timestamp/);
  }

  const overflow = createLoginRateLimiter({
    windowMs: 10,
    maxAttempts: 2,
    maxTrackedAddresses: 1,
    now: () => Number.MAX_SAFE_INTEGER - 5
  });
  assert.throws(() => overflow.getState("client-a"), /safe timestamp range/);

  const valid = createLoginRateLimiter({
    windowMs: 10,
    maxAttempts: 2,
    maxTrackedAddresses: 1,
    now: () => 100
  });
  assert.ok(valid.getState("client-a").state);
});

test("revalidates the clock before recording a failure", () => {
  let time = 100;
  const limiter = createLoginRateLimiter({
    windowMs: 100,
    maxAttempts: 2,
    maxTrackedAddresses: 1,
    now: () => time
  });
  const state = limiter.getState("client-a").state;
  time = NaN;
  assert.throws(() => limiter.recordFailure(state), /safe integer timestamp/);
  assert.equal(state.count, 0);
});
