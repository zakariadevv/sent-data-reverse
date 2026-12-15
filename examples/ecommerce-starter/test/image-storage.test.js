import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLocalImageStorageAdapter } from "../image-storage.js";

const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);

test("stores and retrieves validated image bytes with an opaque public URL", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-images-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    const saved = await storage.put({ bytes: png, contentType: "image/png" });
    assert.match(saved.url, /^\/media\/[0-9a-f-]{36}\.png$/);
    assert.equal(saved.contentType, "image/png");
    assert.deepEqual(await storage.get(saved.id), { bytes: png, contentType: "image/png" });
    assert.equal(await storage.delete(saved.id), true);
    assert.equal(await storage.get(saved.id), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("rejects spoofed formats, unsupported types, and oversized images", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-images-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory, maxBytes: 16 });
    await assert.rejects(storage.put({ bytes: Buffer.from("not png!"), contentType: "image/png" }), /valid JPEG/);
    await assert.rejects(storage.put({ bytes: png, contentType: "image/svg+xml" }), /valid JPEG/);
    await assert.rejects(storage.put({ bytes: Buffer.alloc(17), contentType: "image/png" }), /upload limit/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("lists stored image metadata without exposing symlinks or file contents", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-list-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    const saved = await storage.put({ bytes: png, contentType: "image/png" });
    const images = await storage.list();
    assert.equal(images.length, 1);
    assert.deepEqual(images[0], {
      id: saved.id,
      url: saved.url,
      contentType: "image/png",
      size: png.length,
      modifiedAt: images[0].modifiedAt
    });
    assert.equal(typeof images[0].modifiedAt, "string");
    assert.equal(Object.hasOwn(images[0], "bytes"), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("rejects unsafe image storage configuration and identifiers", async () => {
  assert.throws(() => createLocalImageStorageAdapter({ directory: "" }), /directory/);
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-images-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    assert.equal(await storage.get("../secret.png"), undefined);
    assert.equal(await storage.delete("../secret.png"), false);
    assert.equal(await storage.get("------------------------------------.png"), undefined);
    assert.equal(await storage.delete("------------------------------------.png"), false);
    assert.equal(await storage.get("12345678-1234-1234-1234-123456789abc.png"), undefined);
    assert.equal(await storage.delete("12345678-1234-1234-1234-123456789abc.png"), false);
    assert.equal(await storage.get("12345678-1234-0234-8234-123456789abc.png"), undefined);
    assert.equal(await storage.delete("12345678-1234-0234-8234-123456789abc.png"), false);
    assert.equal(await storage.get("12345678-1234-4234-7234-123456789abc.png"), undefined);
    assert.equal(await storage.delete("12345678-1234-4234-7234-123456789abc.png"), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("enforces image count and aggregate storage quotas without partial writes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-quota-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory, maxBytes: 16, maxImages: 2, maxTotalBytes: 24 });
    const first = await storage.put({ bytes: png, contentType: "image/png" });
    assert.deepEqual(await storage.usage(), { count: 1, totalBytes: png.length });
    await storage.put({ bytes: png, contentType: "image/png" });
    await assert.rejects(storage.put({ bytes: png, contentType: "image/png" }), error => error.statusCode === 507);
    assert.deepEqual(await storage.usage(), { count: 2, totalBytes: 24 });
    await storage.delete(first.id);
    assert.deepEqual(await storage.usage(), { count: 1, totalBytes: 12 });
    await storage.put({ bytes: png, contentType: "image/png" });
    assert.deepEqual(await storage.usage(), { count: 2, totalBytes: 24 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("serializes concurrent uploads so quotas cannot be exceeded in one process", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-race-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory, maxImages: 1, maxTotalBytes: 24 });
    const results = await Promise.allSettled([
      storage.put({ bytes: png, contentType: "image/png" }),
      storage.put({ bytes: png, contentType: "image/png" })
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.filter(result => result.status === "rejected" && result.reason.statusCode === 507).length, 1);
    assert.deepEqual(await storage.usage(), { count: 1, totalBytes: 12 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("serializes deletion with uploads so freed quota is immediately reusable", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-delete-race-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory, maxImages: 1, maxTotalBytes: 12 });
    const first = await storage.put({ bytes: png, contentType: "image/png" });
    const [deleted, replacement] = await Promise.all([
      storage.delete(first.id),
      storage.put({ bytes: png, contentType: "image/png" })
    ]);
    assert.equal(deleted, true);
    assert.notEqual(replacement.id, first.id);
    assert.deepEqual(await storage.usage(), { count: 1, totalBytes: png.length });
    assert.equal(await storage.get(first.id), undefined);
    assert.deepEqual(await storage.get(replacement.id), { bytes: png, contentType: "image/png" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("does not expose or count symlinks placed in the image directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-symlink-"));
  const outside = path.join(directory, "..", "sdr-outside-" + process.pid + ".png");
  const linkId = "12345678-1234-4234-8234-123456789abc.png";
  try {
    await writeFile(outside, png);
    await symlink(outside, path.join(directory, linkId));
    const storage = createLocalImageStorageAdapter({ directory });
    assert.equal(await storage.get(linkId), undefined);
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.usage(), { count: 0, totalBytes: 0 });
    assert.equal(await storage.delete(linkId), true);
    assert.deepEqual(await storage.get(linkId), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test("publishes complete images atomically and cleans temporary files", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-atomic-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    const saved = await storage.put({ bytes: png, contentType: "image/png" });
    assert.deepEqual(await readdir(directory), [saved.id]);
    assert.deepEqual(await storage.get(saved.id), { bytes: png, contentType: "image/png" });
    assert.deepEqual(await storage.usage(), { count: 1, totalBytes: png.length });
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("accepts every documented image format and preserves its verified MIME type", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-formats-"));
  const fixtures = [
    { contentType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff]), extension: ".jpg" },
    { contentType: "image/png", bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), extension: ".png" },
    { contentType: "image/gif", bytes: Buffer.from("GIF89a"), extension: ".gif" },
    { contentType: "image/webp", bytes: Buffer.from("RIFF0000WEBP"), extension: ".webp" }
  ];
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    for (const fixture of fixtures) {
      const saved = await storage.put(fixture);
      assert.ok(saved.id.endsWith(fixture.extension));
      assert.equal(saved.contentType, fixture.contentType);
      assert.deepEqual(await storage.get(saved.id), { bytes: fixture.bytes, contentType: fixture.contentType });
    }
    assert.deepEqual(await storage.usage(), {
      count: fixtures.length,
      totalBytes: fixtures.reduce((total, fixture) => total + fixture.bytes.length, 0)
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects image bytes when their declared MIME type does not match the signature", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-mime-mismatch-"));
  try {
    const storage = createLocalImageStorageAdapter({ directory });
    await assert.rejects(
      storage.put({ bytes: Buffer.from("GIF89a"), contentType: "image/png" }),
      /valid JPEG, PNG, GIF, and WebP/
    );
    assert.deepEqual(await storage.usage(), { count: 0, totalBytes: 0 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("refuses oversized or signature-mismatched files already present on disk", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-tampered-"));
  const oversizedId = "12345678-1234-4234-8234-123456789abc.png";
  const spoofedId = "12345678-1234-4234-8234-123456789abd.png";
  try {
    await writeFile(path.join(directory, oversizedId), Buffer.alloc(17, 1));
    await writeFile(path.join(directory, spoofedId), Buffer.from("not a png"));
    const storage = createLocalImageStorageAdapter({ directory, maxBytes: 16 });
    assert.equal(await storage.get(oversizedId), undefined);
    assert.equal(await storage.get(spoofedId), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("omits oversized and signature-mismatched files from the media library", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-list-tampered-"));
  const oversizedId = "12345678-1234-4234-8234-123456789abc.png";
  const spoofedId = "12345678-1234-4234-8234-123456789abd.png";
  const validId = "12345678-1234-4234-8234-123456789abe.png";
  try {
    await writeFile(path.join(directory, oversizedId), Buffer.alloc(17, 1));
    await writeFile(path.join(directory, spoofedId), Buffer.from("not a png"));
    await writeFile(path.join(directory, validId), png);
    const storage = createLocalImageStorageAdapter({ directory, maxBytes: 16 });
    assert.deepEqual((await storage.list()).map(image => image.id), [validId]);
    // Invalid files still consume disk space and therefore remain in quota usage.
    assert.deepEqual(await storage.usage(), { count: 3, totalBytes: 17 + 9 + png.length });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects files that grow beyond the configured limit before they can be served or listed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-growth-"));
  const id = "12345678-1234-4234-8234-123456789abc.png";
  try {
    // The adapter must enforce the byte cap on the read itself, not trust stat().
    await writeFile(path.join(directory, id), Buffer.concat([png, Buffer.alloc(32)]));
    const storage = createLocalImageStorageAdapter({ directory, maxBytes: 16 });
    assert.equal(await storage.get(id), undefined);
    assert.deepEqual(await storage.list(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("retries directory initialization after a transient filesystem failure", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "sdr-image-init-retry-"));
  const directory = path.join(parent, "storage");
  try {
    // A regular file at the target path makes the first mkdir fail with EEXIST.
    await writeFile(directory, "temporary blocker");
    const storage = createLocalImageStorageAdapter({ directory });
    await assert.rejects(storage.usage(), error => error.code === "EEXIST");

    await rm(directory);
    assert.deepEqual(await storage.usage(), { count: 0, totalBytes: 0 });

    const saved = await storage.put({ bytes: png, contentType: "image/png" });
    assert.deepEqual(await storage.get(saved.id), { bytes: png, contentType: "image/png" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});


test("shares quota serialization across adapter instances using the same directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdr-image-shared-lock-"));
  try {
    const firstStorage = createLocalImageStorageAdapter({ directory, maxImages: 1, maxTotalBytes: 12 });
    const secondStorage = createLocalImageStorageAdapter({ directory, maxImages: 1, maxTotalBytes: 12 });
    const results = await Promise.allSettled([
      firstStorage.put({ bytes: png, contentType: "image/png" }),
      secondStorage.put({ bytes: png, contentType: "image/png" })
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.filter(result => result.status === "rejected" && result.reason.statusCode === 507).length, 1);
    assert.deepEqual(await firstStorage.usage(), { count: 1, totalBytes: png.length });
    assert.equal((await firstStorage.list()).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
