// Folder sync through Google Drive for Desktop. Layout under <root>/Ember/:
//   Meetings/                    the notes folder
//   Recordings/<id>/             finished screen recordings (optional)
//   sync/devices/<deviceId>/     device.json, dictionary.json, templates.json, library.json
// Each device writes only its own folder, so Drive never has to make conflict copies of the state.
// Every device reads all of them and merges (see merge.js).

const EventEmitter = require("node:events");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { loadDevice } = require("./device");
const { mergeRecords, pruneTombstones } = require("./merge");

const KINDS = ["dictionary", "templates", "library"];
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_FOUND = "Sync folder not found. Is Google Drive running?";

// How each kind sits in its file, following the spec's layout.
const CODECS = {
  dictionary: {
    encode: (records) => ({ version: 1, entries: records }),
    decode: (file) => file?.entries || {},
  },
  templates: {
    encode: (records) => ({ version: 1, templates: records }),
    decode: (file) => file?.templates || {},
  },
  library: {
    encode(records) {
      const folders = {};
      const meetings = {};
      for (const [key, record] of Object.entries(records)) {
        if (key.startsWith("folder:")) folders[key.slice(7)] = record;
        else if (key.startsWith("meeting:")) meetings[key.slice(8)] = record;
      }
      return { version: 1, folders, meetings };
    },
    decode(file) {
      const records = {};
      for (const [id, record] of Object.entries(file?.folders || {})) records[`folder:${id}`] = record;
      for (const [stem, record] of Object.entries(file?.meetings || {})) records[`meeting:${stem}`] = record;
      return records;
    },
  },
};

// Windows (and Drive's virtual drive) briefly lock a file while another process reads, writes or
// uploads it. Those errors are retried; if a file stays locked the caller hears about it.
const TRANSIENT = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);

class TransientError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(action, delayMs, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!TRANSIENT.has(error.code) || attempt >= attempts) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

async function writeJson(filePath, value, delayMs = 50) {
  const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp`);
  await fsp.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await withRetry(() => fsp.rename(temporaryPath, filePath), delayMs);
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

class SyncService extends EventEmitter {
  constructor({ root, userDataDir, deviceName, platform = process.platform, appVersion = "", pollMs = 45_000, debounceMs = 2_000, watch = true, now = Date.now, onConnect = null, readFile = fsp.readFile, retryDelayMs = 50 }) {
    super();
    this.root = root ? path.resolve(root) : null;
    this.userDataDir = userDataDir;
    this.deviceName = deviceName;
    this.platform = platform;
    this.appVersion = appVersion;
    this.pollMs = pollMs;
    this.debounceMs = debounceMs;
    this.watchEnabled = watch;
    this.now = now;
    this.onConnect = onConnect;
    this.readFile = readFile;
    this.retryDelayMs = retryDelayMs;
    this.deviceId = null;
    this.state = { state: "off", message: "", lastSyncAt: null, devices: 0 };
    this.own = {};
    this.pending = new Map();
    this.lastEmitted = new Map();
    this.timers = { debounce: null, poll: null, watch: null };
    this.watchers = [];
    this.running = false;
    this.writing = Promise.resolve();
  }

  get emberDir() {
    return path.join(this.root, "Ember");
  }

  get meetingsDir() {
    return path.join(this.emberDir, "Meetings");
  }

  get recordingsDir() {
    return path.join(this.emberDir, "Recordings");
  }

  get devicesDir() {
    return path.join(this.emberDir, "sync", "devices");
  }

  get ownDir() {
    return path.join(this.devicesDir, this.deviceId);
  }

  // null when the file is missing or not valid JSON (skipped); throws TransientError if it stays locked.
  async #readJson(filePath) {
    let text;
    try {
      text = await withRetry(() => this.readFile(filePath, "utf8"), this.retryDelayMs);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (TRANSIENT.has(error.code)) throw new TransientError(`${path.basename(filePath)} is busy`);
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  #setStatus(changes) {
    const next = { ...this.state, ...changes };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    this.emit("status", this.status());
  }

  #fail(message) {
    this.#setStatus({ state: "error", message });
  }

  status() {
    return { ...this.state };
  }

  // The root is checked, never created: if Drive isn't mounted we write nothing at all.
  #rootReady() {
    if (this.root && isDirectory(this.root)) return true;
    this.#fail(NOT_FOUND);
    return false;
  }

  #writeJson(filePath, value) {
    return writeJson(filePath, value, this.retryDelayMs);
  }

  async ensureLayout() {
    if (!this.deviceId) this.deviceId = loadDevice(this.userDataDir).id;
    for (const dir of [this.meetingsDir, this.recordingsDir, this.ownDir]) await fsp.mkdir(dir, { recursive: true });
    await this.#writeJson(path.join(this.ownDir, "device.json"), {
      id: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      appVersion: this.appVersion,
      lastSeen: this.now(),
    });
  }

  /** Returns true when the folder is there and sync is running. Polling retries a missing folder. */
  async start() {
    this.running = true;
    clearInterval(this.timers.poll);
    this.timers.poll = setInterval(() => void this.refresh(), this.pollMs);
    this.timers.poll.unref?.();
    return this.#connect();
  }

  async #connect() {
    if (!this.#rootReady()) return false;
    try {
      await this.ensureLayout();
      for (const kind of KINDS) {
        const file = await this.#readJson(path.join(this.ownDir, `${kind}.json`));
        this.own[kind] = file ? CODECS[kind].decode(file) : null;
      }
      await this.onConnect?.();
    } catch (error) {
      this.#fail(`Couldn't use the sync folder: ${error.message}`);
      return false;
    }
    this.#watch();
    this.#setStatus({ state: "ok", message: "" });
    return true;
  }

  #watch() {
    if (!this.watchEnabled || this.watchers.length) return;
    for (const dir of [path.join(this.emberDir, "sync"), this.meetingsDir]) {
      try {
        const watcher = fs.watch(dir, { recursive: true }, () => {
          clearTimeout(this.timers.watch);
          this.timers.watch = setTimeout(() => void this.refresh(), 1_000);
        });
        watcher.on("error", () => {});
        this.watchers.push(watcher);
      } catch {
        // Some Drive mounts can't be watched; polling covers them.
      }
    }
  }

  stop() {
    this.running = false;
    for (const timer of Object.values(this.timers)) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    this.#setStatus({ state: "off", message: "" });
  }

  /** The records this device last published, to diff local data against. null before the first. */
  baseline(kind) {
    return this.own[kind] ?? null;
  }

  publish(kind, records) {
    if (!CODECS[kind]) throw new Error(`Unknown sync kind: ${kind}`);
    this.pending.set(kind, records);
    clearTimeout(this.timers.debounce);
    this.timers.debounce = setTimeout(() => void this.flush(), this.debounceMs);
  }

  /** Writes whatever is waiting now, instead of after the debounce. */
  flush() {
    clearTimeout(this.timers.debounce);
    const run = this.writing.then(() => this.#writePending());
    this.writing = run.catch(() => {});
    return run;
  }

  async #writePending() {
    if (!this.pending.size) return;
    if (!this.#rootReady() || !this.deviceId) return; // kept pending until the folder is back
    for (const [kind, records] of [...this.pending]) {
      const pruned = pruneTombstones(records, this.now());
      const body = CODECS[kind].encode(pruned);
      try {
        const filePath = path.join(this.ownDir, `${kind}.json`);
        if (JSON.stringify(this.own[kind]) !== JSON.stringify(pruned) || !fs.existsSync(filePath)) {
          await fsp.mkdir(this.ownDir, { recursive: true });
          await this.#writeJson(filePath, body);
        }
        this.own[kind] = pruned;
        this.pending.delete(kind);
      } catch (error) {
        this.#fail(`Couldn't write to the sync folder: ${error.message}`);
        return;
      }
    }
  }

  async #deviceDirs() {
    const names = await fsp.readdir(this.devicesDir);
    return names.filter((name) => DEVICE_ID.test(name)).map((name) => path.join(this.devicesDir, name));
  }

  /** Every device's records for one kind, merged. Unreadable or partial files are skipped. */
  async readMerged(kind) {
    const perDevice = [];
    for (const dir of await this.#deviceDirs()) {
      const file = await this.#readJson(path.join(dir, `${kind}.json`));
      if (file) perDevice.push({ deviceId: path.basename(dir), records: CODECS[kind].decode(file) });
    }
    return mergeRecords(perDevice);
  }

  async #meetingsSignature() {
    const names = (await fsp.readdir(this.meetingsDir)).sort();
    const parts = [];
    for (const name of names) {
      const stat = await fsp.stat(path.join(this.meetingsDir, name)).catch(() => null);
      parts.push(`${name}:${stat?.mtimeMs ?? 0}:${stat?.size ?? 0}`);
    }
    return parts.join("|");
  }

  #emitIfChanged(kind, value, signature = JSON.stringify(value)) {
    if (this.lastEmitted.get(kind) === signature) return;
    const first = !this.lastEmitted.has(kind);
    this.lastEmitted.set(kind, signature);
    // The first look at the Meetings folder is a baseline, not a change.
    if (kind === "meetings" && first) return;
    this.emit("changed", kind, value);
  }

  /** Re-reads every device and the Meetings folder; emits "changed" for anything that differs. */
  async refresh() {
    if (!this.running) return false;
    if (!this.deviceId || this.state.state === "error") {
      if (!(await this.#connect())) return false;
    } else if (!this.#rootReady()) {
      return false;
    }
    try {
      await this.flush();
      // Read everything first: a file that stays locked skips this round instead of emitting a
      // merge that leaves a device out.
      const merged = {};
      for (const kind of KINDS) merged[kind] = await this.readMerged(kind);
      for (const kind of KINDS) this.#emitIfChanged(kind, merged[kind]);
      this.#emitIfChanged("meetings", null, await this.#meetingsSignature());
      const devices = (await this.#deviceDirs()).filter((dir) => fs.existsSync(path.join(dir, "device.json"))).length;
      this.#setStatus({ state: "ok", message: "", lastSyncAt: this.now(), devices });
      return true;
    } catch (error) {
      if (error instanceof TransientError) return false;
      this.#fail(error.code === "ENOENT" ? NOT_FOUND : `Couldn't read the sync folder: ${error.message}`);
      return false;
    }
  }
}

module.exports = { SyncService, KINDS, NOT_FOUND };
