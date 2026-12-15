import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rm, lstat, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const FORMATS = {
  "image/jpeg": { extension: ".jpg", matches: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  "image/png": { extension: ".png", matches: (bytes) => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/gif": { extension: ".gif", matches: (bytes) => bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) },
  "image/webp": { extension: ".webp", matches: (bytes) => bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" }
};
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|gif|webp)$/i;
const directoryWriteQueues = new Map();

async function readBoundedFile(handle, maxBytes) {
  // Read at most maxBytes + 1 even if another process grows the file after
  // stat(), so a concurrent mutation cannot trigger an unbounded readFile().
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }
  if (bytesRead > maxBytes) return undefined;
  return buffer.subarray(0, bytesRead);
}

/**
 * Local image storage adapter for the runnable starter.
 * Production deployments can provide the same put/get/delete contract using
 * object storage without changing SDR's value or publishing adapters.
 */
export function createLocalImageStorageAdapter({
  directory,
  maxBytes = 5 * 1024 * 1024,
  maxImages = 1000,
  maxTotalBytes = 500 * 1024 * 1024
}) {
  if (typeof directory !== "string" || !directory.trim()) throw new TypeError("directory must be a non-empty path.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError("maxBytes must be a positive safe integer.");
  if (!Number.isSafeInteger(maxImages) || maxImages < 1) throw new TypeError("maxImages must be a positive safe integer.");
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1) throw new TypeError("maxTotalBytes must be a positive safe integer.");

  const root = path.resolve(directory);
  let ready;
  let writeQueue = Promise.resolve();
  const ensureDirectory = () => {
    if (!ready) {
      ready = mkdir(root, { recursive: true, mode: 0o700 }).catch(error => {
        // A transient filesystem error must not poison this adapter forever.
        // Clear only this failed attempt so the next operation can retry.
        ready = undefined;
        throw error;
      });
    }
    return ready;
  };

  async function usage() {
    let count = 0;
    let totalBytes = 0;
    for (const name of await readdir(root)) {
      if (!SAFE_ID.test(name)) continue;
      try {
        const info = await lstat(path.join(root, name));
        // Never count symlinks: storage usage must describe files owned by this adapter.
        if (!info.isFile() || info.isSymbolicLink()) continue;
        count += 1;
        totalBytes += info.size;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return { count, totalBytes };
  }

  function withWriteLock(operation) {
    // Share the queue between adapter instances targeting the same resolved
    // directory, so in-process quota checks cannot race each other.
    const previous = directoryWriteQueues.get(root) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.catch(() => {});
    directoryWriteQueues.set(root, tail);
    void tail.then(() => {
      if (directoryWriteQueues.get(root) === tail) directoryWriteQueues.delete(root);
    });
    return result;
  }

  return Object.freeze({
    async put({ bytes, contentType }) {
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
      if (data.length < 1 || data.length > maxBytes) throw new RangeError("Image size must be within the configured upload limit.");
      const format = FORMATS[contentType];
      if (!format || !format.matches(data)) throw new TypeError("Only valid JPEG, PNG, GIF, and WebP images are accepted.");
      await ensureDirectory();
      return withWriteLock(async () => {
        const current = await usage();
        if (current.count >= maxImages || data.length > maxTotalBytes - current.totalBytes) {
          const error = new RangeError("Image storage quota exceeded.");
          error.statusCode = 507;
          throw error;
        }
        const id = randomUUID() + format.extension;
        const temporaryPath = path.join(root, ".upload-" + randomUUID() + ".tmp");
        const finalPath = path.join(root, id);
        try {
          // Write outside the public ID namespace, then atomically publish the
          // complete file so readers never observe a partially written image.
          await writeFile(temporaryPath, data, { flag: "wx", mode: 0o600 });
          await rename(temporaryPath, finalPath);
        } finally {
          await rm(temporaryPath, { force: true });
        }
        return Object.freeze({ id, url: "/media/" + id, contentType, size: data.length });
      });
    },
    async get(id) {
      if (typeof id !== "string" || !SAFE_ID.test(id)) return undefined;
      try {
        const extension = path.extname(id).toLowerCase();
        const contentType = Object.entries(FORMATS).find(([, value]) => value.extension === extension)?.[0];
        if (!contentType) return undefined;
        // O_NOFOLLOW closes the lstat/read race and prevents a media ID from
        // being redirected through a symlink to a file outside the storage root.
        const handle = await open(path.join(root, id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await handle.stat();
          // Bound reads even if a file is replaced or modified outside this adapter.
          if (!info.isFile() || info.size < 1 || info.size > maxBytes) return undefined;
          const bytes = await readBoundedFile(handle, maxBytes);
          // Re-check the actual bytes: the on-disk file may have changed after
          // the stat call, and its extension alone is never proof of its format.
          if (!bytes || bytes.length < 1 || !FORMATS[contentType].matches(bytes)) return undefined;
          return { bytes, contentType };
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ELOOP") return undefined;
        throw error;
      }
    },
    async usage() {
      await ensureDirectory();
      return Object.freeze(await usage());
    },
    async list() {
      await ensureDirectory();
      const images = [];
      for (const name of await readdir(root)) {
        if (!SAFE_ID.test(name)) continue;
        try {
          const info = await lstat(path.join(root, name));
          if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) continue;
          const contentType = Object.entries(FORMATS).find(([, value]) => value.extension === path.extname(name).toLowerCase())?.[0];
          if (!contentType) continue;
          // Listing is also a trust boundary: don't advertise files that the
          // media route would refuse to serve because their contents changed.
          const handle = await open(path.join(root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          try {
            const current = await handle.stat();
            if (!current.isFile() || current.size < 1 || current.size > maxBytes) continue;
            const bytes = await readBoundedFile(handle, maxBytes);
            if (!bytes || bytes.length < 1 || !FORMATS[contentType].matches(bytes)) continue;
            images.push(Object.freeze({
              id: name,
              url: "/media/" + name,
              contentType,
              size: bytes.length,
              modifiedAt: current.mtime.toISOString()
            }));
          } finally {
            await handle.close();
          }
        } catch (error) {
          if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
        }
      }
      images.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.id.localeCompare(b.id));
      return Object.freeze(images);
    },
    async delete(id) {
      if (typeof id !== "string" || !SAFE_ID.test(id)) return false;
      return withWriteLock(async () => {
        try { await rm(path.join(root, id)); return true; }
        catch (error) { if (error.code === "ENOENT") return false; throw error; }
      });
    }
  });
}
