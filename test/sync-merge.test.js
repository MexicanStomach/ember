const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  mergeRecords,
  pruneTombstones,
  dictionaryToRecords,
  recordsToDictionary,
  libraryToRecords,
  recordsToLibrary,
} = require("../src/sync/merge");
const { loadDeviceId } = require("../src/sync/device");

test("the newest edit wins", () => {
  const merged = mergeRecords([
    { deviceId: "a", records: { x: { term: "Old", updatedAt: 1 } } },
    { deviceId: "b", records: { x: { term: "New", updatedAt: 2 } } },
  ]);
  assert.equal(merged.x.term, "New");
});

test("a tie goes to the larger device id, whatever order devices are read in", () => {
  const a = { deviceId: "aaa", records: { x: { term: "From A", updatedAt: 5 } } };
  const b = { deviceId: "bbb", records: { x: { term: "From B", updatedAt: 5 } } };
  assert.equal(mergeRecords([a, b]).x.term, "From B");
  assert.equal(mergeRecords([b, a]).x.term, "From B");
});

test("a newer deletion beats an older edit and is kept as a tombstone", () => {
  const merged = mergeRecords([
    { deviceId: "a", records: { x: { term: "Kept", updatedAt: 1 } } },
    { deviceId: "b", records: { x: { deleted: true, updatedAt: 2 } } },
  ]);
  assert.equal(merged.x.deleted, true);
  assert.equal(merged.x.updatedAt, 2);
});

test("an older deletion loses to a newer edit", () => {
  const merged = mergeRecords([
    { deviceId: "a", records: { x: { deleted: true, updatedAt: 1 } } },
    { deviceId: "b", records: { x: { term: "Back", updatedAt: 3 } } },
  ]);
  assert.equal(merged.x.deleted, undefined);
  assert.equal(merged.x.term, "Back");
});

test("records without a usable timestamp are ignored", () => {
  const merged = mergeRecords([{ deviceId: "a", records: { x: { term: "No time" }, y: null, z: { term: "Ok", updatedAt: 1 } } }]);
  assert.deepEqual(Object.keys(merged), ["z"]);
});

test("old tombstones are pruned, recent ones and live records stay", () => {
  const day = 864e5;
  const now = 200 * day;
  const pruned = pruneTombstones(
    {
      gone: { deleted: true, updatedAt: now - 91 * day },
      recent: { deleted: true, updatedAt: now - 5 * day },
      live: { term: "Old but alive", updatedAt: now - 300 * day },
    },
    now,
  );
  assert.deepEqual(Object.keys(pruned).sort(), ["live", "recent"]);
});

test("the dictionary round-trips through records keyed by lower-case term", () => {
  const entries = [
    { term: "Priya", heardAs: ["pre ya"] },
    { term: "Ember", heardAs: [] },
  ];
  const records = dictionaryToRecords(entries, {}, 10);
  assert.deepEqual(Object.keys(records).sort(), ["ember", "priya"]);
  assert.deepEqual(records.priya, { term: "Priya", heardAs: ["pre ya"], updatedAt: 10 });
  assert.deepEqual(recordsToDictionary(records), [
    { term: "Ember", heardAs: [] },
    { term: "Priya", heardAs: ["pre ya"] },
  ]);
});

test("an unchanged entry keeps its old timestamp and a changed one gets a new one", () => {
  const prev = dictionaryToRecords([{ term: "Priya", heardAs: [] }, { term: "Ember", heardAs: [] }], {}, 10);
  const next = dictionaryToRecords([{ term: "Priya", heardAs: ["pre ya"] }, { term: "Ember", heardAs: [] }], prev, 20);
  assert.equal(next.priya.updatedAt, 20);
  assert.equal(next.ember.updatedAt, 10);
});

test("removing an entry turns it into a tombstone, and it stays deleted", () => {
  const prev = dictionaryToRecords([{ term: "Priya", heardAs: [] }, { term: "Ember", heardAs: [] }], {}, 10);
  const next = dictionaryToRecords([{ term: "Ember", heardAs: [] }], prev, 20);
  assert.deepEqual(next.priya, { deleted: true, updatedAt: 20 });
  assert.deepEqual(recordsToDictionary(next), [{ term: "Ember", heardAs: [] }]);
  const later = dictionaryToRecords([{ term: "Ember", heardAs: [] }], next, 30);
  assert.deepEqual(later.priya, { deleted: true, updatedAt: 20 });
});

test("without a previous state (first sync) nothing is tombstoned", () => {
  const records = dictionaryToRecords([{ term: "Ember", heardAs: [] }], null, 10);
  assert.deepEqual(Object.keys(records), ["ember"]);
});

test("two devices editing the same term offline converge on the newest, and a deletion isn't resurrected", () => {
  const base = dictionaryToRecords([{ term: "Priya", heardAs: [] }, { term: "Zed", heardAs: [] }], {}, 1);
  // PC changes Priya at 5; Mac changes Priya at 7 and deletes Zed at 6.
  const pc = dictionaryToRecords([{ term: "Priya", heardAs: ["pc"] }, { term: "Zed", heardAs: [] }], base, 5);
  const mac = dictionaryToRecords([{ term: "Priya", heardAs: ["mac"] }], base, 7);
  mac.zed.updatedAt = 6;
  const merged = mergeRecords([
    { deviceId: "pc", records: pc },
    { deviceId: "mac", records: mac },
  ]);
  assert.deepEqual(recordsToDictionary(merged), [{ term: "Priya", heardAs: ["mac"] }]);
  // The PC applies the merge, then edits something else: Zed stays deleted.
  const pcLater = dictionaryToRecords([...recordsToDictionary(merged), { term: "New", heardAs: [] }], merged, 9);
  const again = mergeRecords([
    { deviceId: "pc", records: pcLater },
    { deviceId: "mac", records: mac },
  ]);
  assert.equal(again.zed.deleted, true);
  assert.deepEqual(recordsToDictionary(again).map((entry) => entry.term), ["New", "Priya"]);
});

test("library metadata becomes folder and meeting records and comes back", () => {
  const metadata = {
    folders: [{ id: "f1", name: "Clients" }],
    meetings: { "2026-12-01-0900": { title: "Kickoff", folderId: "f1", tags: ["acme"] } },
  };
  const records = libraryToRecords(metadata, {}, 10);
  assert.deepEqual(records["folder:f1"], { name: "Clients", updatedAt: 10 });
  assert.deepEqual(records["meeting:2026-12-01-0900"], { title: "Kickoff", folderId: "f1", tags: ["acme"], updatedAt: 10 });
  assert.deepEqual(recordsToLibrary(records), metadata);
});

test("a deleted folder drops out of its meetings when the library comes back", () => {
  const records = {
    "folder:f1": { deleted: true, updatedAt: 3 },
    "meeting:2026-12-01-0900": { title: "Kickoff", folderId: "f1", updatedAt: 2 },
  };
  assert.deepEqual(recordsToLibrary(records), { folders: [], meetings: { "2026-12-01-0900": { title: "Kickoff" } } });
});

test("the device id is created once and then reused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-device-"));
  try {
    const first = loadDeviceId(dir);
    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.equal(loadDeviceId(dir), first);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "sync-device.json"), "utf8"));
    assert.equal(saved.id, first);
    assert.equal(saved.name, os.hostname());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
