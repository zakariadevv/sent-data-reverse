import { createSdr } from "@sdr/core";

export const BACKUP_FORMAT = "sdr-store-backup";
export const BACKUP_VERSION = 1;
export const BACKUP_MAX_BYTES = 1024 * 1024;

function invalidBackup(message) {
  const error = new TypeError(message);
  error.statusCode = 400;
  return error;
}

function isRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Reflect.ownKeys(value).every(key => {
      if (typeof key !== "string") return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return Boolean(descriptor && descriptor.enumerable === true && Object.hasOwn(descriptor, "value"));
    });
  } catch {
    // Proxies and exotic objects are not valid backup documents.
    return false;
  }
}

function snapshotRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const snapshot = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) {
        return undefined;
      }
      // Read the descriptor once. Never re-trigger a potentially hostile Proxy get trap.
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

function hasExactKeys(value, expected) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function isCanonicalTimestamp(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
  } catch {
    return false;
  }
}

export async function createStoreBackup({ sdr, now = () => new Date() }) {
  if (!sdr || typeof sdr.values !== "function" || typeof sdr.getSchema !== "function") {
    throw new TypeError("sdr must expose values() and getSchema().");
  }
  const createdAt = now();
  if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) {
    throw new TypeError("now() must return a valid Date.");
  }
  return Object.freeze({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: createdAt.toISOString(),
    values: await sdr.values()
  });
}

export async function restoreStoreBackup({ sdr, schema, backup }) {
  if (!sdr || typeof sdr.setValue !== "function" || typeof sdr.values !== "function") {
    throw new TypeError("sdr must expose setValue() and values().");
  }
  if (!isRecord(schema)) throw invalidBackup("Invalid SDR backup document.");
  const envelope = snapshotRecord(backup);
  if (!envelope ||
      envelope.format !== BACKUP_FORMAT || envelope.version !== BACKUP_VERSION ||
      !isCanonicalTimestamp(envelope.createdAt) ||
      !hasExactKeys(envelope, ["format", "version", "createdAt", "values"])) {
    throw invalidBackup("Invalid SDR backup document.");
  }
  const values = snapshotRecord(envelope.values);
  if (!values) throw invalidBackup("Invalid SDR backup document.");

  const keys = Object.keys(schema).sort();
  const backupKeys = Object.keys(values).sort();
  if (keys.length !== backupKeys.length || keys.some((key, index) => key !== backupKeys[index])) {
    throw invalidBackup("Backup keys do not match the current store schema.");
  }

  const staged = new Map();
  const validator = createSdr({
    schema,
    adapter: {
      async get(key) { return staged.get(key); },
      async set(key, value) { staged.set(key, structuredClone(value)); }
    }
  });
  try {
    for (const key of keys) await validator.setValue(key, values[key]);
  } catch (error) {
    const message = error instanceof Error && error.message
      ? error.message
      : "Backup values failed schema validation.";
    const failure = invalidBackup(message);
    failure.cause = error;
    throw failure;
  }

  const previous = await sdr.values();
  const applied = [];
  try {
    for (const key of keys) {
      applied.push(key);
      await sdr.setValue(key, values[key]);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const key of applied.reverse()) {
      try { await sdr.setValue(key, previous[key]); }
      catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    if (rollbackErrors.length) {
      const failure = new AggregateError([error, ...rollbackErrors], "Backup restore failed and rollback was incomplete.");
      failure.statusCode = 500;
      throw failure;
    }
    throw error;
  }
  return Object.freeze({ restoredKeys: keys });
}


export async function serializeStoreBackup({ sdr, now, maxBytes = BACKUP_MAX_BYTES }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive safe integer.");
  }
  const backup = await createStoreBackup({ sdr, ...(now ? { now } : {}) });
  const serialized = JSON.stringify(backup, null, 2);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    const error = new RangeError("Backup exceeds the 1 MiB download limit.");
    error.statusCode = 413;
    throw error;
  }
  return serialized;
}
