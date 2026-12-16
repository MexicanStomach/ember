// Connects the sync folder to the app: publishes local dictionary, template and library changes,
// and applies what other devices changed. main.js only calls configure(), localChanged() and
// refresh(), and hears about applied changes through onApplied(kind).

const EventEmitter = require("node:events");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { SyncService } = require("./sync-service");
const { isInside } = require("./paths");
const { copyExistingNotes } = require("./files");
const { mergeRecords, dictionaryToRecords, recordsToDictionary, libraryToRecords, recordsToLibrary } = require("./merge");

const OFF = { state: "off", message: "", lastSyncAt: null, devices: 0 };

class AppSync extends EventEmitter {
  constructor({ userDataDir, deviceName = os.hostname(), appVersion = "", store, library, onApplied = () => {}, serviceOptions = {} }) {
    super();
    this.userDataDir = userDataDir;
    this.deviceName = deviceName;
    this.appVersion = appVersion;
    this.store = store;
    this.library = library;
    this.onApplied = onApplied;
    this.serviceOptions = serviceOptions;
    this.service = null;
    this.root = null;
    // What local data was last derived from, per kind: local values are diffed against it.
    this.applied = {};
    this.queue = Promise.resolve();
    this.queued = 0;
  }

  status() {
    return this.service ? this.service.status() : { ...OFF };
  }

  get recordingsDir() {
    return this.service?.status().state === "ok" ? this.service.recordingsDir : null;
  }

  /** Starts, restarts or stops sync for {enabled, root}. Resolves true when it's running. */
  async configure({ enabled, root } = {}) {
    const wanted = enabled && root ? path.resolve(root) : null;
    if (this.service && this.root === wanted) return this.service.status().state === "ok";
    this.stop();
    if (!wanted) {
      this.emit("status", this.status());
      return false;
    }
    this.root = wanted;
    this.applied = {};
    const service = new SyncService({
      root: wanted,
      userDataDir: this.userDataDir,
      deviceName: this.deviceName,
      platform: process.platform,
      appVersion: this.appVersion,
      ...this.serviceOptions,
      onConnect: () => this.#seed(service),
    });
    this.service = service;
    service.on("status", (status) => this.emit("status", status));
    service.on("changed", (kind, merged) => {
      this.queue = this.queue.then(() => this.#apply(kind, merged)).catch((error) => console.error(`Sync couldn't apply ${kind}:`, error.message));
    });
    const started = await service.start();
    if (started) await this.refresh();
    return started;
  }

  stop() {
    this.service?.removeAllListeners();
    this.service?.stop();
    this.service = null;
    this.root = null;
  }

  async refresh() {
    if (!this.service) return false;
    const ok = await this.service.refresh();
    await this.queue;
    return ok;
  }

  async flush() {
    await this.queue;
    await this.service?.flush();
  }

  /** True while a local change is still waiting to be written to the sync folder. */
  hasPending() {
    return Boolean(this.service) && (this.queued > 0 || this.service.pending.size > 0);
  }

  /** Flushes, giving up after `ms`. Resolves true when everything was written in time. */
  async flushWithin(ms) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const flushed = this.flush().then(() => !this.hasPending(), () => false);
    try {
      return await Promise.race([flushed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Call after a local edit of "dictionary", "templates" or "library". */
  localChanged(kind) {
    if (!this.service) return;
    this.queued += 1;
    this.queue = this.queue
      .then(async () => this.#publish(kind))
      .catch((error) => console.error(`Sync couldn't publish ${kind}:`, error.message))
      .finally(() => {
        this.queued -= 1;
      });
  }

  async #records(kind, prev) {
    const now = Date.now();
    if (kind === "dictionary") return dictionaryToRecords(this.store.runtime().dictionary, prev, now);
    if (kind === "templates") return this.store.runtime().customTemplates;
    if (kind === "library") return libraryToRecords(await this.library.syncMetadata(), prev, now);
    throw new Error(`Unknown sync kind: ${kind}`);
  }

  async #publish(kind) {
    if (!this.service) return;
    this.service.publish(kind, await this.#records(kind, this.applied[kind] ?? this.service.baseline(kind)));
  }

  // On (re)connecting, local data goes out first, against what this device published last time.
  // On a first sync there's nothing to diff against, so nothing local counts as deleted.
  async #seed(service) {
    for (const kind of ["dictionary", "templates", "library"]) {
      service.publish(kind, await this.#records(kind, this.applied[kind] ?? service.baseline(kind)));
    }
    await service.flush();
  }

  async #apply(kind, remote) {
    if (!this.service) return;
    if (kind === "meetings") {
      this.onApplied("meetings");
      return;
    }
    // A local edit made since the last apply but not yet published is merged in, not lost.
    const local = await this.#records(kind, this.applied[kind] ?? this.service.baseline(kind));
    const merged = mergeRecords([
      { deviceId: "", records: remote },
      { deviceId: this.service.deviceId || "", records: local },
    ]);
    this.applied[kind] = merged;
    if (kind === "dictionary") {
      const next = recordsToDictionary(merged);
      if (JSON.stringify(next) !== JSON.stringify(this.store.runtime().dictionary)) {
        await this.store.applySync({ dictionary: next });
        this.onApplied(kind);
      }
    } else if (kind === "templates") {
      if (JSON.stringify(merged) !== JSON.stringify(this.store.runtime().customTemplates)) {
        await this.store.applySync({ customTemplates: merged });
        this.onApplied(kind);
      }
    } else if (kind === "library") {
      const next = recordsToLibrary(merged);
      if (JSON.stringify(next) !== JSON.stringify(recordsToLibrary(libraryToRecords(await this.library.syncMetadata(), null, 0)))) {
        await this.library.applySyncedMetadata(next);
        this.onApplied(kind);
      }
    }
    // Keeps this device's file in step with what it now has, so a restart diffs from here.
    await this.#publish(kind);
  }
}

/**
 * The notes folder to use. While sync points it into a Drive folder that isn't there (Drive not
 * running, or not mounted yet), notes go to the previous local folder instead of failing, and
 * nothing is created where Drive should be.
 */
function effectiveNotesDir({ notesDir, sync }, exists = (dir) => fs.existsSync(dir)) {
  if (!sync?.enabled || !sync.root) return notesDir;
  if (!isInside(notesDir, sync.root) || exists(sync.root)) return notesDir;
  return sync.previousNotesDir || path.join(os.homedir(), "MeetingNotes");
}

/**
 * Remembers when notes started falling back to the local folder (in a small file, so a restart
 * meanwhile doesn't forget), and when the Drive folder is back copies the notes made since then
 * into it. Never overwrites a file already in Drive.
 */
class OfflineNotes {
  constructor({ statePath, now = Date.now }) {
    this.statePath = statePath;
    this.now = now;
  }

  #read() {
    try {
      const state = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      return state && typeof state.from === "string" && typeof state.to === "string" && Number.isFinite(state.since) ? state : null;
    } catch {
      return null;
    }
  }

  /**
   * Call whenever the notes folder is worked out: `wanted` is the configured one, `effective` the
   * one in use. Resolves to {copied, skipped, notes} once Drive is back (notes: how many .md
   * notes were among the copied files), else null.
   */
  async update({ wanted, effective }) {
    if (!wanted || !effective) return null;
    const state = this.#read();
    const same = (left, right) => path.resolve(left) === path.resolve(right);
    if (!same(wanted, effective)) {
      if (!state || !same(state.from, effective) || !same(state.to, wanted)) {
        await fsp.mkdir(path.dirname(this.statePath), { recursive: true });
        await fsp.writeFile(this.statePath, `${JSON.stringify({ from: effective, to: wanted, since: this.now() })}\n`);
      }
      return null;
    }
    if (!state) return null;
    let result = null;
    if (same(state.to, wanted)) {
      const copiedNames = [];
      result = await copyExistingNotes(state.from, wanted, { since: state.since, copiedNames });
      result.notes = copiedNames.filter((name) => name.endsWith(".md")).length;
    }
    await fsp.rm(this.statePath, { force: true });
    return result;
  }
}

module.exports = { AppSync, OfflineNotes, effectiveNotesDir };
