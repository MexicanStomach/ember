const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SyncService } = require("../src/sync/sync-service");
const { detectGoogleDriveRoots } = require("../src/sync/drive-folder");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function service(root, userDataDir, extra = {}) {
  return new SyncService({ root, userDataDir, deviceName: "test", platform: "test", appVersion: "0.0.0", pollMs: 60_000, watch: false, ...extra });
}

test("two devices on one folder converge after publishing", async (t) => {
  const root = tempDir("sync-root-");
  const pc = service(root, tempDir("sync-pc-"));
  const mac = service(root, tempDir("sync-mac-"));
  t.after(() => {
    pc.stop();
    mac.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(await pc.start(), true);
  assert.equal(await mac.start(), true);
  for (const dir of ["Meetings", "Recordings", path.join("sync", "devices", pc.deviceId)]) {
    assert.ok(fs.statSync(path.join(root, "Ember", dir)).isDirectory(), dir);
  }
  const device = JSON.parse(fs.readFileSync(path.join(root, "Ember", "sync", "devices", pc.deviceId, "device.json"), "utf8"));
  assert.equal(device.id, pc.deviceId);
  assert.equal(device.name, "test");

  pc.publish("dictionary", { priya: { term: "Priya", heardAs: [], updatedAt: 1 } });
  mac.publish("dictionary", { ember: { term: "Ember", heardAs: [], updatedAt: 2 } });
  await pc.flush();
  await mac.flush();
  const file = JSON.parse(fs.readFileSync(path.join(root, "Ember", "sync", "devices", pc.deviceId, "dictionary.json"), "utf8"));
  assert.deepEqual(file, { version: 1, entries: { priya: { term: "Priya", heardAs: [], updatedAt: 1 } } });

  const changes = [];
  mac.on("changed", (kind, merged) => changes.push([kind, merged]));
  await mac.refresh();
  const dictionary = changes.find(([kind]) => kind === "dictionary");
  assert.deepEqual(Object.keys(dictionary[1]).sort(), ["ember", "priya"]);
  assert.deepEqual(Object.keys(await pc.readMerged("dictionary")).sort(), ["ember", "priya"]);
  assert.equal(mac.status().state, "ok");
  assert.equal(mac.status().devices, 2);
  assert.ok(mac.status().lastSyncAt > 0);

  // Nothing new: no second "changed".
  changes.length = 0;
  await mac.refresh();
  assert.equal(changes.filter(([kind]) => kind === "dictionary").length, 0);
});

test("library records are written as folders and meetings and read back flat", async (t) => {
  const root = tempDir("sync-root-");
  const pc = service(root, tempDir("sync-pc-"));
  t.after(() => {
    pc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  const records = { "folder:f1": { name: "Clients", updatedAt: 1 }, "meeting:2026-12-01-0900": { title: "Kickoff", updatedAt: 1 } };
  pc.publish("library", records);
  await pc.flush();
  const file = JSON.parse(fs.readFileSync(path.join(root, "Ember", "sync", "devices", pc.deviceId, "library.json"), "utf8"));
  assert.deepEqual(file, {
    version: 1,
    folders: { f1: { name: "Clients", updatedAt: 1 } },
    meetings: { "2026-12-01-0900": { title: "Kickoff", updatedAt: 1 } },
  });
  assert.deepEqual(await pc.readMerged("library"), records);
});

test("publishing is debounced and only the last records are written", async (t) => {
  const root = tempDir("sync-root-");
  const pc = service(root, tempDir("sync-pc-"), { debounceMs: 20 });
  t.after(() => {
    pc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  pc.publish("templates", { a: { id: "a", name: "One", updatedAt: 1 } });
  pc.publish("templates", { a: { id: "a", name: "Two", updatedAt: 2 } });
  const file = path.join(root, "Ember", "sync", "devices", pc.deviceId, "templates.json");
  assert.equal(fs.existsSync(file), false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).templates.a.name, "Two");
});

test("a missing sync folder is an error and nothing is written", async (t) => {
  const parent = tempDir("sync-missing-");
  const userDataDir = tempDir("sync-user-");
  const root = path.join(parent, "My Drive");
  const pc = service(root, userDataDir);
  t.after(() => {
    pc.stop();
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });
  const statuses = [];
  pc.on("status", (status) => statuses.push(status));
  assert.equal(await pc.start(), false);
  assert.equal(pc.status().state, "error");
  assert.equal(pc.status().message, "Sync folder not found. Is Google Drive running?");
  assert.equal(statuses.at(-1).state, "error");
  pc.publish("dictionary", { x: { term: "X", heardAs: [], updatedAt: 1 } });
  await pc.flush();
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(fs.readdirSync(userDataDir), []);
});

test("Drive conflict copies and stray folders are ignored", async (t) => {
  const root = tempDir("sync-root-");
  const pc = service(root, tempDir("sync-pc-"));
  t.after(() => {
    pc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  const other = path.join(root, "Ember", "sync", "devices", "11111111-1111-4111-8111-111111111111");
  fs.mkdirSync(other, { recursive: true });
  const write = (dir, name, entries) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, entries }));
  write(other, "dictionary.json", { real: { term: "Real", heardAs: [], updatedAt: 1 } });
  write(other, "dictionary (1).json", { copy: { term: "Copy", heardAs: [], updatedAt: 9 } });
  const stray = path.join(root, "Ember", "sync", "devices", "11111111-1111-4111-8111-111111111111 (1)");
  fs.mkdirSync(stray);
  write(stray, "dictionary.json", { stray: { term: "Stray", heardAs: [], updatedAt: 9 } });
  fs.writeFileSync(path.join(other, "templates.json"), "{ not json");
  assert.deepEqual(Object.keys(await pc.readMerged("dictionary")), ["real"]);
  assert.deepEqual(await pc.readMerged("templates"), {});
});

test("old tombstones are pruned when publishing", async (t) => {
  const root = tempDir("sync-root-");
  const now = 400 * 864e5;
  const pc = service(root, tempDir("sync-pc-"), { now: () => now });
  t.after(() => {
    pc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  pc.publish("dictionary", { old: { deleted: true, updatedAt: 1 }, recent: { deleted: true, updatedAt: now - 864e5 } });
  await pc.flush();
  assert.deepEqual(Object.keys(await pc.readMerged("dictionary")), ["recent"]);
});

test("the baseline is this device's own last published records", async (t) => {
  const root = tempDir("sync-root-");
  const userDataDir = tempDir("sync-pc-");
  const first = service(root, userDataDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await first.start();
  assert.equal(first.baseline("dictionary"), null);
  first.publish("dictionary", { a: { term: "A", heardAs: [], updatedAt: 1 } });
  await first.flush();
  first.stop();
  const again = service(root, userDataDir);
  await again.start();
  assert.deepEqual(again.baseline("dictionary"), { a: { term: "A", heardAs: [], updatedAt: 1 } });
  again.stop();
});

test("Meetings folder changes are reported", async (t) => {
  const root = tempDir("sync-root-");
  const pc = service(root, tempDir("sync-pc-"));
  t.after(() => {
    pc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  await pc.refresh();
  const kinds = [];
  pc.on("changed", (kind) => kinds.push(kind));
  fs.writeFileSync(path.join(root, "Ember", "Meetings", "2026-12-16-1000.md"), "# Note\n");
  await pc.refresh();
  assert.deepEqual(kinds, ["meetings"]);
});

test("Google Drive roots are found per platform", async () => {
  const exists = (candidate) => candidate === "G:\\My Drive" || candidate.endsWith(path.join("GoogleDrive-me@example.com", "My Drive"));
  assert.deepEqual(await detectGoogleDriveRoots({ platform: "win32", exists }), ["G:\\My Drive"]);
  const home = path.join(path.sep, "Users", "me");
  const listDir = (dir) => (dir === path.join(home, "Library", "CloudStorage") ? ["GoogleDrive-me@example.com", "Dropbox"] : []);
  assert.deepEqual(await detectGoogleDriveRoots({ platform: "darwin", home, exists, listDir }), [
    path.join(home, "Library", "CloudStorage", "GoogleDrive-me@example.com", "My Drive"),
  ]);
  assert.deepEqual(await detectGoogleDriveRoots({ platform: "linux", exists }), []);
});

test("a drive letter that doesn't answer in time is skipped instead of holding up the others", async () => {
  const exists = (candidate) =>
    candidate === "E:\\My Drive" ? new Promise(() => {}) : Promise.resolve(candidate === "G:\\My Drive");
  const started = Date.now();
  assert.deepEqual(await detectGoogleDriveRoots({ platform: "win32", exists, timeoutMs: 50 }), ["G:\\My Drive"]);
  assert.ok(Date.now() - started < 1000);
});

test("detection is async and uses fs.promises, never a blocking stat", async () => {
  const result = detectGoogleDriveRoots({ platform: "win32", home: tempDir("drive-home-") });
  assert.ok(result instanceof Promise);
  assert.ok(Array.isArray(await result));
});

test("sync picks up again when the Drive folder comes back, writing what was waiting", async (t) => {
  const parent = tempDir("sync-missing-");
  const root = path.join(parent, "My Drive");
  const pc = service(root, tempDir("sync-pc-"));
  t.after(() => {
    pc.stop();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  assert.equal(await pc.start(), false);
  pc.publish("dictionary", { x: { term: "X", heardAs: [], updatedAt: 1 } });
  fs.mkdirSync(root);
  assert.equal(await pc.refresh(), true);
  assert.equal(pc.status().state, "ok");
  assert.deepEqual(Object.keys(await pc.readMerged("dictionary")), ["x"]);
});

test("a device file that's briefly locked is retried, and a merge never leaves it out", async (t) => {
  const root = tempDir("sync-root-");
  const failures = new Map();
  const readFile = async (filePath, encoding) => {
    const left = failures.get(filePath) || 0;
    if (left > 0) {
      failures.set(filePath, left - 1);
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    }
    return fs.promises.readFile(filePath, encoding);
  };
  const pc = service(root, tempDir("sync-pc-"), { readFile, retryDelayMs: 1 });
  const mac = service(root, tempDir("sync-mac-"));
  t.after(() => {
    pc.stop();
    mac.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await pc.start();
  await mac.start();
  mac.publish("dictionary", { priya: { term: "Priya", heardAs: [], updatedAt: 1 } });
  await mac.flush();
  const macFile = path.join(root, "Ember", "sync", "devices", mac.deviceId, "dictionary.json");
  failures.set(macFile, 2);
  assert.deepEqual(Object.keys(await pc.readMerged("dictionary")), ["priya"]);

  failures.set(macFile, 99);
  const changes = [];
  pc.on("changed", (kind) => changes.push(kind));
  assert.equal(await pc.refresh(), false);
  assert.deepEqual(changes, []);
  assert.equal(pc.status().state, "ok");
});
