import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function fileNameFor(key) {
  if (typeof key !== "string" || !SAFE_KEY.test(key)) {
    throw new TypeError("Storage keys must contain 1-128 safe characters.");
  }
  return `${Buffer.from(key, "utf8").toString("base64url")}.json`;
}

function isJsonValue(value, ancestors = new WeakSet(), depth = 0) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || depth > 100 || ancestors.has(value)) return false;

  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  } else {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, String(index))) return false;
    }
  }

  ancestors.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    if (Array.isArray(value) && key === "length") continue;
    if (Array.isArray(value) && (!Number.isSafeInteger(Number(key)) || Number(key) < 0 || String(Number(key)) !== key || Number(key) >= value.length)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) return false;
    if (!isJsonValue(descriptor.value, ancestors, depth + 1)) return false;
  }
  ancestors.delete(value);
  return true;
}

function assertJsonValue(value) {
  try {
    if (isJsonValue(value)) return;
  } catch {
    // Reflection traps on hostile proxies are treated as invalid input.
  }
  throw new TypeError("File adapter values must be lossless JSON data.");
}

function serializeJsonValue(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      items.push(serializeJsonValue(value[index]));
    }
    return `[${items.join(",")}]`;
  }
  const entries = [];
  for (const key of Object.keys(value)) {
    entries.push(`${JSON.stringify(key)}:${serializeJsonValue(value[key])}`);
  }
  return `{${entries.join(",")}}`;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Creates a local JSON-file adapter.
 *
 * Writes and conditional operations use per-key exclusive lock directories.
 * Locks are shared by adapter instances and Node processes using the same
 * local filesystem. A crashed process can leave a lock behind; after the
 * configured timeout, operations fail safely rather than stealing a lock.
 */
export function createFileAdapter({ directory, lockTimeoutMs = 10_000 }) {
  if (typeof directory !== "string" || directory.trim() === "") {
    throw new TypeError("directory must be a non-empty path.");
  }
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
    throw new TypeError("lockTimeoutMs must be a positive integer.");
  }

  const storageDirectory = path.resolve(directory);
  let directoryReady;

  function ensureDirectory() {
    directoryReady ??= mkdir(storageDirectory, { recursive: true, mode: 0o700 });
    return directoryReady;
  }

  function targetPath(key) {
    return path.join(storageDirectory, fileNameFor(key));
  }

  async function readStored(destination, key) {
    try {
      return JSON.parse(await readFile(destination, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      if (error instanceof SyntaxError) {
        throw new Error(`Stored SDR value for "${key}" contains invalid JSON.`, { cause: error });
      }
      throw error;
    }
  }

  async function withKeyLock(destination, operation) {
    const lockDirectory = `${destination}.lock`;
    const deadline = Date.now() + lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        await mkdir(lockDirectory, { mode: 0o700 });
        acquired = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) {
          const lockError = new Error(
            `Timed out waiting for SDR file lock for "${path.basename(destination)}". If no writer is active, inspect and remove the stale lock directory: ${lockDirectory}`
          );
          lockError.code = "SDR_FILE_LOCK_TIMEOUT";
          throw lockError;
        }
        await delay(10);
      }
    }

    try {
      return await operation();
    } finally {
      await rm(lockDirectory, { recursive: true, force: true });
    }
  }

  async function writeStored(destination, value) {
    assertJsonValue(value);
    const serialized = serializeJsonValue(value);
    const temporary = path.join(storageDirectory, `.tmp-${randomUUID()}`);
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, destination);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  return Object.freeze({
    async get(key) {
      await ensureDirectory();
      return readStored(targetPath(key), key);
    },

    async set(key, value) {
      await ensureDirectory();
      const destination = targetPath(key);
      return withKeyLock(destination, () => writeStored(destination, value));
    },

    async delete(key) {
      await ensureDirectory();
      const destination = targetPath(key);
      return withKeyLock(destination, async () => {
        try {
          await rm(destination);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      });
    },

    async compareAndSet(key, expectedValue, nextValue) {
      await ensureDirectory();
      const destination = targetPath(key);
      return withKeyLock(destination, async () => {
        const current = await readStored(destination, key);
        if (!isDeepStrictEqual(current, expectedValue)) return false;
        await writeStored(destination, nextValue);
        return true;
      });
    },

    async compareAndDelete(key, expectedValue) {
      await ensureDirectory();
      const destination = targetPath(key);
      return withKeyLock(destination, async () => {
        const current = await readStored(destination, key);
        if (!isDeepStrictEqual(current, expectedValue)) return false;
        try {
          await rm(destination);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        return true;
      });
    }
  });
}
