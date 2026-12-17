// Screen recordings other devices copied to <sync>/Ember/Recordings/<id>/: listed from their
// meta.json alone (the videos stay online-only in Drive until played), served read-only, and
// copied into this device's library on request.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { isInside } = require("./paths");
const { ID_PATTERN } = require("../recordings");

const MEDIA = { video: "recording.mp4", thumb: "recording.jpg" };

function ownRecording(meta, own) {
  if (meta.deviceId) return Boolean(own?.id) && meta.deviceId === own.id;
  // Recordings copied before meta.json had a device id: only the name to go on.
  return Boolean(own?.name) && meta.device === own.name;
}

async function readMeta(dir, readFile) {
  try {
    const meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8"));
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    if (typeof meta.createdAt !== "string" || Number.isNaN(Date.parse(meta.createdAt))) return null;
    return meta;
  } catch {
    return null;
  }
}

/**
 * Other devices' recordings in `recordingsDir`, newest first: {id, title, createdAt, duration,
 * deviceName, deviceId, dir, files}. `own` is this device's {id, name}. Folders still being
 * written (.partial), without a video, or with a missing or unreadable meta.json are left out.
 * Reads nothing but the folder listings and meta.json, so no video is downloaded to list it.
 */
async function listRemoteRecordings(recordingsDir, own, { readFile = fsp.readFile } = {}) {
  if (!recordingsDir) return [];
  let entries;
  try {
    entries = await fsp.readdir(recordingsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    const dir = path.join(recordingsDir, entry.name);
    const files = await fsp.readdir(dir).catch(() => []);
    if (!files.includes("meta.json") || !files.includes(MEDIA.video)) continue;
    const meta = await readMeta(dir, readFile);
    if (!meta || ownRecording(meta, own)) continue;
    list.push({
      id: entry.name,
      title: String(meta.title || "").trim() || "Untitled recording",
      createdAt: meta.createdAt,
      duration: Number(meta.duration) || 0,
      deviceName: String(meta.device || "").trim() || "another device",
      deviceId: typeof meta.deviceId === "string" ? meta.deviceId : null,
      dir,
      files: files.filter((name) => name !== "meta.json"),
    });
  }
  return list.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** The file for ember-media://remote-recording/<id>/<kind>, or null for anything else. */
function remoteMediaFile(recordingsDir, id, kind) {
  if (!recordingsDir || typeof id !== "string" || !ID_PATTERN.test(id) || !Object.hasOwn(MEDIA, kind)) return null;
  const file = path.join(recordingsDir, id, MEDIA[kind]);
  return isInside(file, recordingsDir) ? file : null;
}

/**
 * remoteMediaFile, then with links resolved: the real path of the file, or null when it is missing
 * or its real path is not inside the real Recordings folder (a linked folder or file pointing
 * elsewhere on this machine). Use this before serving or copying anything.
 */
async function resolveRemoteMediaFile(recordingsDir, id, kind) {
  const file = remoteMediaFile(recordingsDir, id, kind);
  if (!file) return null;
  try {
    const [realFile, realRoot] = await Promise.all([fsp.realpath(file), fsp.realpath(recordingsDir)]);
    return realFile !== realRoot && isInside(realFile, realRoot) ? realFile : null;
  } catch {
    return null;
  }
}

/**
 * Copies a synced recording into the local library as a recording of its own (a new id, its
 * title and date kept, and where it came from). Never overwrites anything. Importing the same one
 * again gives back the copy already made. Resolves to the local id.
 */
async function importRemoteRecording({ recordingsDir, id, store, now = new Date() }) {
  if (!remoteMediaFile(recordingsDir, id, "video")) throw new Error("Unknown recording.");
  const video = await resolveRemoteMediaFile(recordingsDir, id, "video");
  const meta = video ? await readMeta(path.dirname(video), fsp.readFile) : null;
  if (!meta) throw new Error("That recording isn't in the sync folder any more.");
  const deviceName = String(meta.device || "").trim() || "another device";
  const origin = { deviceId: typeof meta.deviceId === "string" ? meta.deviceId : null, deviceName, id };
  const existing = Object.values(store.items).find((item) => item.origin?.id === id && item.origin.deviceId === origin.deviceId && item.origin.deviceName === deviceName);
  if (existing) return existing.id;

  const localId = store.newId(now);
  const folder = store.folder(localId);
  await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await fsp.copyFile(video, store.file(localId, "video"), fs.constants.COPYFILE_EXCL);
    const thumb = await resolveRemoteMediaFile(recordingsDir, id, "thumb");
    if (thumb) await fsp.copyFile(thumb, store.file(localId, "thumb"), fs.constants.COPYFILE_EXCL);
  } catch (error) {
    await fsp.rm(folder, { recursive: true, force: true });
    throw error;
  }
  await store.add(localId, {
    createdAt: meta.createdAt,
    title: String(meta.title || "").trim(),
    duration: Number(meta.duration) || 0,
    source: `From ${deviceName}`,
    origin,
    status: "ready",
  });
  return localId;
}

/**
 * When to tell the Recordings page to list other devices' recordings again: only when a sync
 * status carries a new lastSyncAt (a finished pass, or sync turning off), and at most once every
 * 30 s; a change inside the window is sent when it ends. The page also lists when it opens.
 */
class RemoteListRefresh {
  constructor({ notify, intervalMs = 30000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { notify, intervalMs, now, setTimer, clearTimer });
    this.lastSyncAt = undefined;
    this.lastSent = -Infinity;
    this.timer = null;
    this.disposed = false;
  }

  status(state) {
    if (this.disposed) return;
    const at = state?.lastSyncAt ?? null;
    if (at === this.lastSyncAt) return;
    this.lastSyncAt = at;
    if (this.timer) return; // already due at the end of the window
    const wait = this.lastSent + this.intervalMs - this.now();
    if (wait <= 0) this.#send();
    else this.timer = this.setTimer(() => {
      this.timer = null;
      this.#send();
    }, wait);
  }

  #send() {
    if (this.disposed) return;
    this.lastSent = this.now();
    this.notify();
  }

  dispose() {
    this.disposed = true;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }
}

module.exports = { listRemoteRecordings, remoteMediaFile, resolveRemoteMediaFile, importRemoteRecording, RemoteListRefresh };
