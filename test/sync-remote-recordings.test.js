const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { listRemoteRecordings, remoteMediaFile, resolveRemoteMediaFile, importRemoteRecording } = require("../src/sync/remote-recordings");
const { RecordingsStore } = require("../src/recordings");

const OWN = { id: "11111111-1111-4111-8111-111111111111", name: "this-pc" };
const OTHER = "22222222-2222-4222-8222-222222222222";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ember-remote-rec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root, id, meta, { video = "video-bytes", thumb = null } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  if (video !== null) fs.writeFileSync(path.join(dir, "recording.mp4"), video);
  if (thumb !== null) fs.writeFileSync(path.join(dir, "recording.jpg"), thumb);
  if (meta !== undefined) fs.writeFileSync(path.join(dir, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta));
  return dir;
}

test("lists other devices' recordings, newest first, with their device name", async (t) => {
  const root = tempDir(t);
  put(root, "20261201-090000", { title: "Older", createdAt: "2026-12-01T09:00:00.000Z", duration: 61, device: "mac", deviceId: OTHER }, { thumb: "jpg" });
  put(root, "20261202-090000", { title: "Newer", createdAt: "2026-12-02T09:00:00.000Z", duration: 12.5, device: "mac", deviceId: OTHER });
  const list = await listRemoteRecordings(root, OWN);
  assert.deepEqual(
    list.map(({ id, title, createdAt, duration, deviceName }) => ({ id, title, createdAt, duration, deviceName })),
    [
      { id: "20261202-090000", title: "Newer", createdAt: "2026-12-02T09:00:00.000Z", duration: 12.5, deviceName: "mac" },
      { id: "20261201-090000", title: "Older", createdAt: "2026-12-01T09:00:00.000Z", duration: 61, deviceName: "mac" },
    ],
  );
  assert.equal(list[1].dir, path.join(root, "20261201-090000"));
  assert.deepEqual(list[1].files.sort(), ["recording.jpg", "recording.mp4"]);
  assert.deepEqual(list[0].files, ["recording.mp4"]);
});

test("leaves out this device's own recordings, by id or (older metas) by name", async (t) => {
  const root = tempDir(t);
  put(root, "20261201-090000", { title: "Mine by id", createdAt: "2026-12-01T09:00:00.000Z", duration: 1, device: "renamed", deviceId: OWN.id });
  put(root, "20261201-090001", { title: "Mine by name", createdAt: "2026-12-01T09:00:01.000Z", duration: 1, device: "this-pc" });
  put(root, "20261201-090002", { title: "Theirs", createdAt: "2026-12-01T09:00:02.000Z", duration: 1, device: "laptop" });
  const list = await listRemoteRecordings(root, OWN);
  assert.deepEqual(list.map((item) => item.title), ["Theirs"]);
});

test("skips partial copies, missing or invalid meta, and folders that aren't recordings", async (t) => {
  const root = tempDir(t);
  const good = { title: "Good", createdAt: "2026-12-01T09:00:00.000Z", duration: 3, device: "mac", deviceId: OTHER };
  put(root, "20261201-090000", good);
  put(root, ".20261201-090001.partial", good);
  put(root, "20261201-090002.partial", good);
  put(root, "20261201-090003", undefined);
  put(root, "20261201-090004", "{not json");
  put(root, "20261201-090005", JSON.stringify([1, 2]));
  put(root, "20261201-090006", { ...good, createdAt: "not a date" });
  put(root, "20261201-090007", good, { video: null });
  put(root, "notes", good);
  fs.writeFileSync(path.join(root, "20261201-090008"), "a file, not a folder");
  const list = await listRemoteRecordings(root, OWN);
  assert.deepEqual(list.map((item) => item.id), ["20261201-090000"]);
});

test("a missing Recordings folder lists nothing", async (t) => {
  const root = tempDir(t);
  assert.deepEqual(await listRemoteRecordings(path.join(root, "nope"), OWN), []);
  assert.deepEqual(await listRemoteRecordings(null, OWN), []);
});

test("listing reads only meta.json, never the video", async (t) => {
  const root = tempDir(t);
  put(root, "20261201-090000", { title: "Good", createdAt: "2026-12-01T09:00:00.000Z", duration: 3, device: "mac", deviceId: OTHER });
  const read = [];
  const readFile = async (file, ...rest) => {
    read.push(path.basename(file));
    return fs.promises.readFile(file, ...rest);
  };
  await listRemoteRecordings(root, OWN, { readFile });
  assert.deepEqual(read, ["meta.json"]);
});

test("media paths stay inside the Recordings folder", (t) => {
  const root = tempDir(t);
  put(root, "20261201-090000", { title: "Good" }, { thumb: "jpg" });
  assert.equal(remoteMediaFile(root, "20261201-090000", "video"), path.join(root, "20261201-090000", "recording.mp4"));
  assert.equal(remoteMediaFile(root, "20261201-090000", "thumb"), path.join(root, "20261201-090000", "recording.jpg"));
  for (const id of ["..", "../20261201-090000", "..\\..\\Windows", "20261201-090000/..", "%2e%2e", "", ".20261201-090000.partial", null]) {
    assert.equal(remoteMediaFile(root, id, "video"), null, `id ${id}`);
  }
  assert.equal(remoteMediaFile(root, "20261201-090000", "meta"), null);
  assert.equal(remoteMediaFile(root, "20261201-090000", "../../etc"), null);
  assert.equal(remoteMediaFile(null, "20261201-090000", "video"), null);
});

test("importing copies into the local library under a new id, keeping the title and origin", async (t) => {
  const root = tempDir(t);
  const local = tempDir(t);
  const remoteId = "20261201-090000";
  put(root, remoteId, { title: "Demo", createdAt: "2026-12-01T09:00:00.000Z", duration: 42, device: "mac", deviceId: OTHER }, { video: "VIDEO", thumb: "THUMB" });
  const store = new RecordingsStore({ dir: local });
  // A local recording with the same id is already there: it must not be touched.
  fs.mkdirSync(store.folder(remoteId), { recursive: true });
  fs.writeFileSync(store.file(remoteId, "video"), "LOCAL");
  await store.add(remoteId, { createdAt: "2026-12-01T09:00:00.000Z", title: "Local one", status: "ready" });

  const id = await importRemoteRecording({ recordingsDir: root, id: remoteId, store, now: new Date(2026, 11, 16, 10, 0, 0) });
  assert.notEqual(id, remoteId);
  assert.equal(fs.readFileSync(store.file(id, "video"), "utf8"), "VIDEO");
  assert.equal(fs.readFileSync(store.file(id, "thumb"), "utf8"), "THUMB");
  assert.equal(fs.readFileSync(store.file(remoteId, "video"), "utf8"), "LOCAL");
  assert.equal(store.get(remoteId).title, "Local one");
  const item = store.get(id);
  assert.equal(item.title, "Demo");
  assert.equal(item.createdAt, "2026-12-01T09:00:00.000Z");
  assert.equal(item.duration, 42);
  assert.deepEqual(item.origin, { deviceId: OTHER, deviceName: "mac", id: remoteId });
  assert.equal(item.source, "From mac");
  // The synced copy is left as it was.
  assert.equal(fs.readFileSync(path.join(root, remoteId, "recording.mp4"), "utf8"), "VIDEO");
  // Saved to recordings.json, so it shows after a restart.
  assert.equal(new RecordingsStore({ dir: local }).get(id).title, "Demo");
});

test("importing the same recording twice gives back the copy already made", async (t) => {
  const root = tempDir(t);
  const local = tempDir(t);
  put(root, "20261201-090000", { title: "Demo", createdAt: "2026-12-01T09:00:00.000Z", duration: 4, device: "mac", deviceId: OTHER });
  const store = new RecordingsStore({ dir: local });
  const first = await importRemoteRecording({ recordingsDir: root, id: "20261201-090000", store });
  const second = await importRemoteRecording({ recordingsDir: root, id: "20261201-090000", store });
  assert.equal(second, first);
  assert.equal(Object.keys(store.items).length, 1);
});

test("importing something that isn't a synced recording fails and leaves nothing behind", async (t) => {
  const root = tempDir(t);
  const local = tempDir(t);
  const store = new RecordingsStore({ dir: local });
  await assert.rejects(importRemoteRecording({ recordingsDir: root, id: "../x", store }));
  await assert.rejects(importRemoteRecording({ recordingsDir: root, id: "20261201-090000", store }));
  put(root, "20261201-090001", { title: "No video", createdAt: "2026-12-01T09:00:00.000Z", duration: 4, device: "mac", deviceId: OTHER }, { video: null });
  await assert.rejects(importRemoteRecording({ recordingsDir: root, id: "20261201-090001", store }));
  assert.deepEqual(Object.keys(store.items), []);
  assert.deepEqual(fs.readdirSync(local).filter((name) => name !== "recordings.json"), []);
});

test("serving resolves links: a recording folder or file linked outside the Recordings folder is refused", async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  put(root, "20261201-090000", { createdAt: "2026-12-01T09:00:00.000Z" });
  assert.equal(await resolveRemoteMediaFile(root, "20261201-090000", "video"), fs.realpathSync(path.join(root, "20261201-090000", "recording.mp4")));
  assert.equal(await resolveRemoteMediaFile(root, "20261201-090000", "thumb"), null, "missing file");
  assert.equal(await resolveRemoteMediaFile(root, "..", "video"), null);

  // A folder in Recordings that is really a junction / symlink to somewhere else.
  fs.writeFileSync(path.join(outside, "recording.mp4"), "private");
  fs.symlinkSync(outside, path.join(root, "20261202-090000"), "junction");
  assert.equal(remoteMediaFile(root, "20261202-090000", "video"), path.join(root, "20261202-090000", "recording.mp4"), "the path alone looks fine");
  assert.equal(await resolveRemoteMediaFile(root, "20261202-090000", "video"), null);

  // A file symlink, where the OS lets us make one.
  const linked = path.join(root, "20261201-090000", "recording.jpg");
  try {
    fs.symlinkSync(path.join(outside, "recording.mp4"), linked, "file");
  } catch {
    return; // Windows without symlink rights: the junction case above covers it
  }
  assert.equal(await resolveRemoteMediaFile(root, "20261201-090000", "thumb"), null);
});

test("a Recordings folder reached through a link still serves its own files", async (t) => {
  const real = tempDir(t);
  const parent = tempDir(t);
  put(real, "20261201-090000", { createdAt: "2026-12-01T09:00:00.000Z" });
  const linkedRoot = path.join(parent, "Recordings");
  fs.symlinkSync(real, linkedRoot, "junction");
  assert.equal(await resolveRemoteMediaFile(linkedRoot, "20261201-090000", "video"), fs.realpathSync(path.join(real, "20261201-090000", "recording.mp4")));
});
