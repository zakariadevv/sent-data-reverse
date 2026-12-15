export function createLoginRateLimiter({
  windowMs,
  maxAttempts,
  maxTrackedAddresses,
  now = Date.now
}) {
  for (const [name, value] of Object.entries({ windowMs, maxAttempts, maxTrackedAddresses })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`${name} must be a positive safe integer.`);
    }
  }
  if (typeof now !== "function") throw new TypeError("now must be a function.");

  const attempts = new Map();
  const stateKeys = new WeakMap();

  function readClock() {
    const currentTime = now();
    if (!Number.isSafeInteger(currentTime)) {
      throw new TypeError("now() must return a safe integer timestamp in milliseconds.");
    }
    return currentTime;
  }

  function getState(key) {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("key must be a non-empty string.");
    }
    const currentTime = readClock();
    let state = attempts.get(key);
    if (state && state.resetAt <= currentTime) {
      attempts.delete(key);
      state = undefined;
    }
    if (!state && attempts.size >= maxTrackedAddresses) {
      for (const [address, attempt] of attempts) {
        if (attempt.resetAt <= currentTime) attempts.delete(address);
      }
      if (attempts.size >= maxTrackedAddresses) {
        let nextAvailableAt = Infinity;
        for (const attempt of attempts.values()) {
          nextAvailableAt = Math.min(nextAvailableAt, attempt.resetAt);
        }
        return { key, state: null, resetAt: nextAvailableAt };
      }
    }
    if (!state) {
      const resetAt = currentTime + windowMs;
      if (!Number.isSafeInteger(resetAt)) {
        throw new RangeError("The rate-limit window exceeds the safe timestamp range.");
      }
      state = { count: 0, resetAt };
      attempts.set(key, state);
      stateKeys.set(state, key);
    }
    return { key, state, resetAt: state.resetAt };
  }

  function recordFailure(state) {
    const key = state && typeof state === "object" ? stateKeys.get(state) : undefined;
    if (!key || attempts.get(key) !== state || state.resetAt <= readClock() ||
        !Number.isSafeInteger(state.count) || state.count >= maxAttempts) {
      throw new TypeError("A valid active attempt state is required.");
    }
    state.count += 1;
  }

  function clear(key) {
    attempts.delete(key);
  }

  return Object.freeze({ getState, recordFailure, clear });
}
