// Sync merge rules. Each device writes only its own records; every device reads them all and
// merges them the same way, so they all end up with the same result:
// for each key the newest updatedAt wins, a tie goes to the larger deviceId, and a deletion is a
// record with deleted: true (a tombstone) so an older copy elsewhere can't bring it back.

const { normalizeDictionary } = require("../dictionary");

const TOMBSTONE_MAX_AGE_MS = 90 * 864e5;

function usable(record) {
  return record && typeof record === "object" && Number.isFinite(record.updatedAt);
}

const MAX_HEARD_AS = 12;

/**
 * perDevice: [{deviceId, records: {key: {updatedAt, deleted?, ...}}}] → the merged records.
 * A first-sync seed (updatedAt 0) always loses to a real edit or deletion, but the heardAs
 * variants it carries are added to the winner (case-insensitive, at most 12), so the second
 * device to turn sync on doesn't wipe the first one's variants, nor lose its own.
 */
function mergeRecords(perDevice = []) {
  const winners = new Map();
  const seeds = new Map();
  for (const { deviceId = "", records } of perDevice) {
    for (const [key, record] of Object.entries(records || {})) {
      if (!usable(record)) continue;
      if (record.updatedAt === 0 && !record.deleted && Array.isArray(record.heardAs)) {
        if (!seeds.has(key)) seeds.set(key, []);
        seeds.get(key).push({ deviceId: String(deviceId), record });
      }
      const current = winners.get(key);
      if (
        !current ||
        record.updatedAt > current.record.updatedAt ||
        (record.updatedAt === current.record.updatedAt && String(deviceId) > current.deviceId)
      ) {
        winners.set(key, { deviceId: String(deviceId), record });
      }
    }
  }
  const merged = {};
  for (const key of [...winners.keys()].sort()) {
    const winner = winners.get(key);
    merged[key] = { ...winner.record };
    if (!winner.record.deleted && seeds.has(key)) unionSeeds(merged[key], winner, seeds.get(key));
  }
  return merged;
}

// Adds seeds' heardAs to the winner, larger deviceId first so every device gets the same list.
// When that adds anything the result is stamped just after the winner, so the device that
// republishes it wins over the winner's own copy and every device ends up with the union.
function unionSeeds(record, winner, seeds) {
  const heardAs = Array.isArray(record.heardAs) ? [...record.heardAs] : [];
  const seen = new Set(heardAs.map((variant) => String(variant).toLowerCase()));
  const before = heardAs.length;
  const others = seeds.filter((seed) => seed.record !== winner.record).sort((a, b) => (a.deviceId < b.deviceId ? 1 : a.deviceId > b.deviceId ? -1 : 0));
  for (const seed of others) {
    for (const variant of seed.record.heardAs) {
      const lower = String(variant).toLowerCase();
      if (heardAs.length >= MAX_HEARD_AS || seen.has(lower) || lower === String(record.term || "").toLowerCase()) continue;
      seen.add(lower);
      heardAs.push(variant);
    }
  }
  if (heardAs.length === before) return;
  record.heardAs = heardAs;
  record.updatedAt = winner.record.updatedAt + 1;
}

function pruneTombstones(records = {}, now = Date.now(), maxAgeMs = TOMBSTONE_MAX_AGE_MS) {
  const kept = {};
  for (const [key, record] of Object.entries(records)) {
    if (record?.deleted && now - record.updatedAt > maxAgeMs) continue;
    kept[key] = record;
  }
  return kept;
}

// The record without its bookkeeping, as a stable string, to tell whether anything changed.
function valueKey(record) {
  const { updatedAt: _updatedAt, deleted: _deleted, ...value } = record || {};
  return JSON.stringify(value, Object.keys(value).sort());
}

/**
 * Turns the current local values ({key: value}) into records, given the records they came from.
 * Unchanged values keep their timestamp, changed or new ones get `now`, and values that were in
 * `prev` but are gone now become tombstones. With no `prev` (the first sync on this device)
 * nothing is tombstoned and everything is a seed stamped 0, so turning sync on never deletes or
 * overwrites another device's data.
 */
function valuesToRecords(values, prev, now) {
  if (prev == null) now = 0;
  const records = {};
  for (const [key, value] of Object.entries(values)) {
    const before = prev?.[key];
    records[key] = before && !before.deleted && valueKey(before) === valueKey(value) ? { ...before } : { ...value, updatedAt: now };
  }
  for (const [key, before] of Object.entries(prev || {})) {
    if (key in records) continue;
    records[key] = before.deleted ? { ...before } : { deleted: true, updatedAt: now };
  }
  return records;
}

function live(records = {}) {
  return Object.entries(records).filter(([, record]) => usable(record) && !record.deleted);
}

function dictionaryToRecords(entries, prev, now = Date.now()) {
  const values = {};
  for (const { term, heardAs } of normalizeDictionary(entries)) values[term.toLowerCase()] = { term, heardAs };
  return valuesToRecords(values, prev, now);
}

function recordsToDictionary(records) {
  const entries = live(records).map(([, { term, heardAs }]) => ({ term, heardAs: heardAs || [] }));
  entries.sort((a, b) => a.term.toLowerCase().localeCompare(b.term.toLowerCase()));
  return normalizeDictionary(entries);
}

// Library metadata (library.json): folders and per-meeting title, folder and tags, flattened into
// "folder:<id>" and "meeting:<stem>" records.
function libraryToRecords(metadata = {}, prev, now = Date.now()) {
  const values = {};
  for (const folder of metadata.folders || []) {
    if (folder?.id && folder?.name) values[`folder:${folder.id}`] = { name: folder.name };
  }
  for (const [stem, meta] of Object.entries(metadata.meetings || {})) {
    const value = {};
    if (meta?.title) value.title = meta.title;
    if (meta?.folderId) value.folderId = meta.folderId;
    if (meta?.tags?.length) value.tags = meta.tags;
    if (Object.keys(value).length) values[`meeting:${stem}`] = value;
  }
  return valuesToRecords(values, prev, now);
}

function recordsToLibrary(records) {
  const folders = [];
  const meetings = {};
  for (const [key, record] of live(records)) {
    if (key.startsWith("folder:") && record.name) folders.push({ id: key.slice(7), name: record.name });
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  const folderIds = new Set(folders.map((folder) => folder.id));
  for (const [key, record] of live(records)) {
    if (!key.startsWith("meeting:")) continue;
    const meta = {};
    if (record.title) meta.title = record.title;
    if (record.folderId && folderIds.has(record.folderId)) meta.folderId = record.folderId;
    if (record.tags?.length) meta.tags = record.tags;
    if (Object.keys(meta).length) meetings[key.slice(8)] = meta;
  }
  return { folders, meetings };
}

module.exports = {
  TOMBSTONE_MAX_AGE_MS,
  mergeRecords,
  pruneTombstones,
  valuesToRecords,
  dictionaryToRecords,
  recordsToDictionary,
  libraryToRecords,
  recordsToLibrary,
};
