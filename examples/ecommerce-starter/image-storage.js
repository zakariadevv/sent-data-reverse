import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const FORMATS = {
  "image/jpeg": { extension: ".jpg", matches: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  "image/png": { extension: ".png", matches: (bytes) => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/gif": { extension: ".gif", matches: (bytes) => bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) },
  "image/webp": { extension: ".webp", matches: (bytes) => bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" }
};
const SAFE_ID = /^[0-9a-f-]{36}\.(?:jpg|png|gif|webp)$/i;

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
  const ensureDirectory = () => (ready ??= mkdir(root, { recursive: true, mode: 0o700 }));

  async function usage() {
    let count = 0;
    let totalBytes = 0;
    for (const name of await readdir(root)) {
      if (!SAFE_ID.test(name)) continue;
      try {
        const info = await stat(path.join(root, name));
        if (!info.isFile()) continue;
        count += 1;
        totalBytes += info.size;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return { count, totalBytes };
  }

  function withWriteLock(operation) {
    const result = writeQueue.then(operation, operation);
    writeQueue = result.catch(() => {});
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
        await writeFile(path.join(root, id), data, { flag: "wx", mode: 0o600 });
        return Object.freeze({ id, url: "/media/" + id, contentType, size: data.length });
      });
    },
    async get(id) {
      if (typeof id !== "string" || !SAFE_ID.test(id)) return undefined;
      try {
        const extension = path.extname(id);
        const contentType = Object.entries(FORMATS).find(([, value]) => value.extension === extension)?.[0];
        if (!contentType) return undefined;
        return { bytes: await readFile(path.join(root, id)), contentType };
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async usage() {
      await ensureDirectory();
      return Object.freeze(await usage());
    },
    async delete(id) {
      if (typeof id !== "string" || !SAFE_ID.test(id)) return false;
      try { await rm(path.join(root, id)); return true; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    }
  });
}
