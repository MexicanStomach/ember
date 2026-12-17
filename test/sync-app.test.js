const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { SettingsStore } = require("../src/settings-store");
const { MeetingLibrary } = require("../src/library");
const { AppSync, OfflineNotes, effectiveNotesDir } = require("../src/sync/app-sync");
const { copyExistingNotes, copyRecordingOut } = require("../src/sync/files");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const safeStorage = { isEncryptionAvailable: () => false };

// One "device": its own userData with settings and a library, synced to the shared root.
async function device(root, name, { dictionary = [] } = {}) {
  const userDataDir = tempDir(`sync-${name}-`);
  const store = await new SettingsStore({ filePath: path.join(userDataDir, "settings.json"), safeStorage }).load();
  if (dictionary.length) await store.save({ dictionary });
  const library = new MeetingLibrary({
    metadataPath: path.join(userDataDir, "library.json"),
    copiesDir: path.join(userDataDir, "library"),
    getNotesDir: () => store.runtime().notesDir || path.join(userDataDir, "notes"),
    notionLedgerPath: path.join(userDataDir, "notion-sync.json"),
    trashItem: async () => {},
  });
  const applied = [];
  const sync = new AppSync({
    userDataDir,
    deviceName: name,
    appVersion: "test",
    store,
    library,
    onApplied: (kind) => applied.push(kind),
    serviceOptions: { pollMs: 60_000, watch: false, debounceMs: 5 },
  });
  return { userDataDir, store, library, sync, applied, root };
}

async function settle(...devices) {
  for (let round = 0; round < 2; round += 1) {
    for (const each of devices) {
      await each.sync.flush();
      await each.sync.refresh();
    }
  }
}

function terms(store) {
  return store.runtime().dictionary.map((entry) => entry.term);
}

test("turning sync on merges both devices' dictionaries without deleting either", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc", { dictionary: [{ term: "Priya", heardAs: [] }] });
  const mac = await device(root, "mac", { dictionary: [{ term: "Ember", heardAs: ["amber"] }] });
  t.after(() => {
    pc.sync.stop();
    mac.sync.stop();
  });
  assert.equal(await pc.sync.configure({ enabled: true, root }), true);
  assert.equal(await mac.sync.configure({ enabled: true, root }), true);
  await settle(pc, mac);
  assert.deepEqual(terms(pc.store), ["Ember", "Priya"]);
  assert.deepEqual(terms(mac.store), ["Ember", "Priya"]);
  assert.ok(mac.applied.includes("dictionary"));
});

test("a deletion on one device reaches the other and isn't brought back by a later edit there", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc", { dictionary: [{ term: "Priya", heardAs: [] }, { term: "Zed", heardAs: [] }] });
  const mac = await device(root, "mac");
  t.after(() => {
    pc.sync.stop();
    mac.sync.stop();
  });
  await pc.sync.configure({ enabled: true, root });
  await mac.sync.configure({ enabled: true, root });
  await settle(pc, mac);
  assert.deepEqual(terms(mac.store), ["Priya", "Zed"]);

  await pc.store.save({ dictionary: [{ term: "Priya", heardAs: [] }] });
  pc.sync.localChanged("dictionary");
  await pc.sync.flush();
  await mac.sync.refresh();
  assert.deepEqual(terms(mac.store), ["Priya"]);

  await mac.store.save({ dictionary: [{ term: "Priya", heardAs: ["pre ya"] }] });
  mac.sync.localChanged("dictionary");
  await settle(mac, pc);
  assert.deepEqual(pc.store.runtime().dictionary, [{ term: "Priya", heardAs: ["pre ya"] }]);
});

test("custom templates and library folders sync too", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc");
  const mac = await device(root, "mac");
  t.after(() => {
    pc.sync.stop();
    mac.sync.stop();
  });
  await pc.sync.configure({ enabled: true, root });
  await mac.sync.configure({ enabled: true, root });
  await pc.store.save({ customTemplates: { "custom-board": { id: "custom-board", name: "Board review", instructions: "Numbers.", sections: ["Metrics"] } } });
  pc.sync.localChanged("templates");
  const folder = await pc.library.createFolder("Clients");
  await pc.library.update("2026-12-01-0900", { title: "Kickoff", folderId: folder.id });
  pc.sync.localChanged("library");
  await settle(pc, mac);
  assert.equal(mac.store.runtime().customTemplates["custom-board"].name, "Board review");
  const list = await mac.library.list();
  assert.deepEqual(list.folders.map((each) => each.name), ["Clients"]);
  assert.ok(mac.applied.includes("library"));
  const metadata = JSON.parse(await fsp.readFile(path.join(mac.userDataDir, "library.json"), "utf8"));
  assert.deepEqual(metadata.meetings["2026-12-01-0900"], { title: "Kickoff", folderId: folder.id });
});

test("a missing Drive folder shows an error and leaves local data alone", async (t) => {
  const missing = path.join(tempDir("sync-missing-"), "My Drive");
  const pc = await device(missing, "pc", { dictionary: [{ term: "Priya", heardAs: [] }] });
  t.after(() => pc.sync.stop());
  const before = await fsp.readFile(path.join(pc.userDataDir, "settings.json"), "utf8");
  const statuses = [];
  pc.sync.on("status", (status) => statuses.push(status));
  assert.equal(await pc.sync.configure({ enabled: true, root: missing }), false);
  assert.equal(pc.sync.status().state, "error");
  assert.equal(pc.sync.status().message, "Sync folder not found. Is Google Drive running?");
  assert.equal(statuses.at(-1).state, "error");
  pc.sync.localChanged("dictionary");
  await pc.sync.flush();
  assert.equal(await fsp.readFile(path.join(pc.userDataDir, "settings.json"), "utf8"), before);
  assert.equal(fs.existsSync(missing), false);
});

test("turning sync off stops it", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc");
  t.after(() => pc.sync.stop());
  await pc.sync.configure({ enabled: true, root });
  assert.equal(pc.sync.status().state, "ok");
  await pc.sync.configure({ enabled: false, root });
  assert.equal(pc.sync.status().state, "off");
});

test("enabling sync points the notes folder at Ember/Meetings and remembers the old one", async () => {
  const userDataDir = tempDir("sync-settings-");
  const store = await new SettingsStore({ filePath: path.join(userDataDir, "settings.json"), safeStorage, defaults: { notesDir: path.join(userDataDir, "old") } }).load();
  const root = tempDir("sync-root-");
  await store.save({ sync: { enabled: true, root, syncRecordings: true } });
  assert.deepEqual(store.runtime().sync, { enabled: true, root, syncRecordings: true, previousNotesDir: path.join(userDataDir, "old") });
  assert.equal(store.runtime().notesDir, path.join(root, "Ember", "Meetings"));
  assert.deepEqual(store.publicState().sync, store.runtime().sync);
  await store.save({ sync: { enabled: false } });
  assert.equal(store.runtime().sync.enabled, false);
  assert.equal(store.runtime().sync.root, root);
  assert.equal(store.runtime().notesDir, path.join(root, "Ember", "Meetings"));
});

test("copying existing notes copies notes, audio and shared screens without overwriting", async () => {
  const from = tempDir("notes-from-");
  const to = tempDir("notes-to-");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.md"), "old note");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.webm"), "audio");
  await fsp.mkdir(path.join(from, "2026-12-01-0900-shared"));
  await fsp.writeFile(path.join(from, "2026-12-01-0900-shared", "slide-1.png"), "png");
  await fsp.writeFile(path.join(from, "2026-12-02-1000.md"), "mine");
  await fsp.writeFile(path.join(from, "notes.txt"), "not a meeting");
  await fsp.writeFile(path.join(to, "2026-12-02-1000.md"), "already there");
  const result = await copyExistingNotes(from, to);
  assert.deepEqual(result, { copied: 3, skipped: 1 });
  assert.equal(await fsp.readFile(path.join(to, "2026-12-01-0900.md"), "utf8"), "old note");
  assert.equal(await fsp.readFile(path.join(to, "2026-12-01-0900-shared", "slide-1.png"), "utf8"), "png");
  assert.equal(await fsp.readFile(path.join(to, "2026-12-02-1000.md"), "utf8"), "already there");
  assert.equal(fs.existsSync(path.join(to, "notes.txt")), false);
  assert.deepEqual(await copyExistingNotes(from, from), { copied: 0, skipped: 0 });
});

test("copying existing notes carries a meeting's separate Me / Them tracks", async () => {
  const from = tempDir("notes-from-");
  const to = tempDir("notes-to-");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.webm"), "audio");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.me.webm"), "mic");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.them.webm"), "system");
  await fsp.writeFile(path.join(from, "2026-12-01-0900.other.webm"), "not a track");
  const copiedNames = [];
  const result = await copyExistingNotes(from, to, { copiedNames });
  assert.deepEqual(result, { copied: 3, skipped: 0 });
  assert.deepEqual(copiedNames.sort(), ["2026-12-01-0900.me.webm", "2026-12-01-0900.them.webm", "2026-12-01-0900.webm"]);
  assert.equal(await fsp.readFile(path.join(to, "2026-12-01-0900.them.webm"), "utf8"), "system");
});

test("a finished recording is copied out with its meta.json", async () => {
  const source = tempDir("recording-");
  const recordingsDir = tempDir("synced-recordings-");
  await fsp.writeFile(path.join(source, "finished.mp4"), "video");
  await fsp.writeFile(path.join(source, "recording.jpg"), "thumb");
  const meta = { title: "Demo", createdAt: "2026-12-16T10:00:00.000Z", duration: 42, device: "pc" };
  const target = await copyRecordingOut({ id: "20261216-100000", video: path.join(source, "finished.mp4"), thumb: path.join(source, "recording.jpg"), meta, recordingsDir });
  assert.equal(target, path.join(recordingsDir, "20261216-100000"));
  assert.equal(await fsp.readFile(path.join(target, "recording.mp4"), "utf8"), "video");
  assert.equal(await fsp.readFile(path.join(target, "recording.jpg"), "utf8"), "thumb");
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(target, "meta.json"), "utf8")), meta);
  await assert.rejects(copyRecordingOut({ id: "../x", video: path.join(source, "finished.mp4"), meta, recordingsDir }));
});

test("while the Drive folder is missing, notes go to the previous local folder", () => {
  const root = path.join(path.sep, "drive", "My Drive");
  const sync = { enabled: true, root, previousNotesDir: path.join(path.sep, "home", "notes") };
  const notesDir = path.join(root, "Ember", "Meetings");
  assert.equal(effectiveNotesDir({ notesDir, sync }, () => false), sync.previousNotesDir);
  assert.equal(effectiveNotesDir({ notesDir, sync }, () => true), notesDir);
  assert.equal(effectiveNotesDir({ notesDir, sync: { ...sync, enabled: false } }, () => false), notesDir);
  const elsewhere = path.join(path.sep, "home", "other");
  assert.equal(effectiveNotesDir({ notesDir: elsewhere, sync }, () => false), elsewhere);
});

test("the second device to turn sync on keeps both devices' heardAs and doesn't bring back deleted terms", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc", { dictionary: [{ term: "Priya", heardAs: ["pre ya"] }, { term: "Zed", heardAs: [] }] });
  const mac = await device(root, "mac", { dictionary: [{ term: "Priya", heardAs: ["pria"] }, { term: "Zed", heardAs: ["zedd"] }] });
  t.after(() => {
    pc.sync.stop();
    mac.sync.stop();
  });
  await pc.sync.configure({ enabled: true, root });
  await settle(pc);
  await pc.store.save({ dictionary: [{ term: "Priya", heardAs: ["pre ya", "preeya"] }] });
  pc.sync.localChanged("dictionary");
  await settle(pc);
  await mac.sync.configure({ enabled: true, root });
  await settle(pc, mac);
  for (const each of [pc, mac]) {
    assert.deepEqual(each.store.runtime().dictionary, [{ term: "Priya", heardAs: ["pre ya", "preeya", "pria"] }]);
  }
});

test("turning sync off puts the notes folder back to the one from before, if it's still there", async () => {
  const userDataDir = tempDir("sync-settings-");
  const old = path.join(userDataDir, "old");
  fs.mkdirSync(old);
  const store = await new SettingsStore({ filePath: path.join(userDataDir, "settings.json"), safeStorage, defaults: { notesDir: old } }).load();
  const root = tempDir("sync-root-");
  await store.save({ sync: { enabled: true, root } });
  assert.equal(store.runtime().notesDir, path.join(root, "Ember", "Meetings"));
  await store.save({ sync: { enabled: false } });
  assert.equal(store.runtime().notesDir, old);
  assert.equal(store.runtime().sync.enabled, false);

  // A notes folder chosen by hand outside the sync folder is left alone.
  await store.save({ sync: { enabled: true } });
  const chosen = path.join(userDataDir, "chosen");
  await store.save({ notesDir: chosen });
  await store.save({ sync: { enabled: false } });
  assert.equal(store.runtime().notesDir, chosen);
});

test("notes recorded while Drive was offline are copied into Drive when it's back", async () => {
  const userDataDir = tempDir("sync-offline-");
  const local = tempDir("notes-local-");
  const drive = path.join(tempDir("sync-root-"), "Ember", "Meetings");
  fs.mkdirSync(drive, { recursive: true });
  const old = path.join(local, "2026-12-01-0900.md");
  await fsp.writeFile(old, "from before sync");
  const longAgo = new Date(Date.now() - 864e5);
  await fsp.utimes(old, longAgo, longAgo);
  await fsp.writeFile(path.join(drive, "2026-12-16-0800.md"), "already in Drive");

  let now = Date.now();
  const tracker = new OfflineNotes({ statePath: path.join(userDataDir, "offline-notes.json"), now: () => now });
  assert.equal(await tracker.update({ wanted: drive, effective: drive }), null);
  // Drive goes away: notes fall back to the local folder.
  assert.equal(await tracker.update({ wanted: drive, effective: local }), null);
  now += 1000;
  assert.equal(await tracker.update({ wanted: drive, effective: local }), null);
  await fsp.writeFile(path.join(local, "2026-12-16-1000.md"), "recorded offline");
  await fsp.writeFile(path.join(local, "2026-12-16-1000.webm"), "audio");
  await fsp.writeFile(path.join(local, "2026-12-16-0800.md"), "same name as one in Drive");
  await fsp.writeFile(path.join(local, "scratch.txt"), "not a meeting");

  // A restart in between still remembers when the fallback began.
  const again = new OfflineNotes({ statePath: path.join(userDataDir, "offline-notes.json"), now: () => now });
  assert.deepEqual(await again.update({ wanted: drive, effective: drive }), { copied: 2, skipped: 1, notes: 1 });
  assert.equal(await fsp.readFile(path.join(drive, "2026-12-16-1000.md"), "utf8"), "recorded offline");
  assert.equal(await fsp.readFile(path.join(drive, "2026-12-16-0800.md"), "utf8"), "already in Drive");
  assert.equal(fs.existsSync(path.join(drive, "2026-12-01-0900.md")), false);
  assert.equal(fs.existsSync(path.join(drive, "scratch.txt")), false);
  // Done once: the next check has nothing to copy.
  assert.equal(await again.update({ wanted: drive, effective: drive }), null);
});

test("changing the notes folder while offline doesn't copy into the new one", async () => {
  const userDataDir = tempDir("sync-offline-");
  const local = tempDir("notes-local-");
  const drive = tempDir("notes-drive-");
  const tracker = new OfflineNotes({ statePath: path.join(userDataDir, "offline-notes.json") });
  await tracker.update({ wanted: drive, effective: local });
  await fsp.writeFile(path.join(local, "2026-12-16-1000.md"), "recorded offline");
  const elsewhere = tempDir("notes-elsewhere-");
  assert.equal(await tracker.update({ wanted: elsewhere, effective: elsewhere }), null);
  assert.deepEqual(await fsp.readdir(elsewhere), []);
});

test("a pending publish is reported until it's flushed, and flushWithin gives up after its cap", async (t) => {
  const root = tempDir("sync-root-");
  const pc = await device(root, "pc");
  t.after(() => pc.sync.stop());
  assert.equal(pc.sync.hasPending(), false);
  await pc.sync.configure({ enabled: true, root });
  await pc.sync.flush();
  assert.equal(pc.sync.hasPending(), false);
  await pc.store.save({ dictionary: [{ term: "Priya", heardAs: [] }] });
  pc.sync.localChanged("dictionary");
  assert.equal(pc.sync.hasPending(), true);
  assert.equal(await pc.sync.flushWithin(3000), true);
  assert.equal(pc.sync.hasPending(), false);
  const own = path.join(root, "Ember", "sync", "devices", pc.sync.service.deviceId, "dictionary.json");
  assert.ok(JSON.parse(await fsp.readFile(own, "utf8")).entries.priya);

  pc.sync.flush = () => new Promise(() => {});
  const started = Date.now();
  assert.equal(await pc.sync.flushWithin(50), false);
  assert.ok(Date.now() - started < 1000);
});
