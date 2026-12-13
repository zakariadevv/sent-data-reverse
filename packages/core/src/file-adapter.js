import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function fileNameFor(key) {
  if (typeof key !== "string" || !SAFE_KEY.test(key)) {
    throw new TypeError("Storage keys must contain 1-128 safe characters.");
  }
  return `${Buffer.from(key, "utf8").toString("base64url")}.json`;
}

/**
 * Creates a local JSON-file adapter.
 *
 * Use a private directory outside the public web root. This adapter is for
 * persistent server filesystems; it is not durable on ephemeral serverless
 * filesystems and does not provide cross-process subscriptions or transactions.
 */
export function createFileAdapter({ directory }) {
  if (typeof directory !== "string" || directory.trim() === "") {
    throw new TypeError("directory must be a non-empty path.");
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

  return Object.freeze({
    async get(key) {
      await ensureDirectory();
      try {
        const raw = await readFile(targetPath(key), "utf8");
        return JSON.parse(raw);
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        if (error instanceof SyntaxError) {
          throw new Error(`Stored SDR value for "${key}" contains invalid JSON.`, { cause: error });
        }
        throw error;
      }
    },

    async set(key, value) {
      await ensureDirectory();
      const destination = targetPath(key);
      const temporary = path.join(storageDirectory, `.tmp-${randomUUID()}`);
      let handle;

      try {
        handle = await open(temporary, "wx", 0o600);
        await handle.writeFile(JSON.stringify(value), "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporary, destination);
      } finally {
        if (handle) await handle.close().catch(() => {});
        await rm(temporary, { force: true }).catch(() => {});
      }
    },

    async delete(key) {
      await ensureDirectory();
      try {
        await rm(targetPath(key));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  });
}
