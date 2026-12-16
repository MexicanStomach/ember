const { EventEmitter } = require("node:events");

// Shares one running transcriber per model between meeting recording and dictation, and keeps
// the dictation model loaded so a hotkey press doesn't wait for the model to start.
// Emits "loading" (model) while the warm model reloads after its worker exited.
class TranscriberService extends EventEmitter {
  constructor({ createTranscriber }) {
    super();
    this.createTranscriber = createTranscriber;
    this.entries = new Map();
    this.warmModelId = null;
    this.lastReloadAt = -Infinity;
  }

  #isRunning(transcriber) {
    return Boolean(transcriber?.child);
  }

  async acquire(model) {
    let entry = this.entries.get(model.id);
    if (entry && entry.ready && !this.#isRunning(entry.transcriber)) {
      this.entries.delete(model.id);
      entry = null;
    }
    if (!entry) {
      const transcriber = this.createTranscriber(model);
      entry = { transcriber, users: 0, ready: false, starting: null };
      const created = entry;
      transcriber.onExit = () => this.#exited(model, created);
      entry.starting = transcriber.start().then(
        () => {
          entry.ready = true;
        },
        (error) => {
          this.entries.delete(model.id);
          throw error;
        },
      );
      this.entries.set(model.id, entry);
    }
    entry.users += 1;
    try {
      await entry.starting;
    } catch (error) {
      entry.users -= 1;
      throw error;
    }
    return entry.transcriber;
  }

  // A caller holding a transcriber whose worker died (a timeout kills it, a crash ends it) gets
  // the model's current one instead, started again if needed; a running one is returned as is.
  async ensureRunning(model, transcriber) {
    if (this.#isRunning(transcriber)) return transcriber;
    return this.acquire(model);
  }

  // True while this model's worker is starting, e.g. right after a crash.
  isLoading(model) {
    const entry = model && this.entries.get(model.id);
    return Boolean(entry && !entry.ready);
  }

  // A warm worker that crashed is reloaded right away, so the next press doesn't wait for it.
  // Only one that had loaded before: a worker failing to start isn't retried in a loop.
  #exited(model, entry) {
    if (this.entries.get(model.id) !== entry) return;
    this.entries.delete(model.id);
    if (!entry.ready || model.id !== this.warmModelId) return;
    // A worker that keeps crashing right after loading waits for the next press instead.
    if (Date.now() - this.lastReloadAt < 10000) return;
    this.lastReloadAt = Date.now();
    this.emit("loading", model);
    this.acquire(model)
      .then(() => this.release(model))
      .catch((error) => console.error("Could not reload the dictation model:", error.message));
  }

  async release(model) {
    const entry = this.entries.get(model.id);
    if (!entry) return;
    entry.users = Math.max(0, entry.users - 1);
    if (entry.users === 0 && model.id !== this.warmModelId) await this.#stop(model.id);
  }

  // Keeps this model loaded between uses; null unloads it once nothing is using it.
  async keepWarm(model) {
    const previous = this.warmModelId;
    this.warmModelId = model?.id || null;
    if (previous && previous !== this.warmModelId && !this.entries.get(previous)?.users) {
      await this.#stop(previous);
    }
    if (model) {
      await this.acquire(model);
      await this.release(model);
    }
  }

  async #stop(modelId) {
    const entry = this.entries.get(modelId);
    if (!entry) return;
    this.entries.delete(modelId);
    await entry.starting?.catch(() => {});
    await entry.transcriber.stop();
  }

  async stopAll() {
    this.warmModelId = null;
    await Promise.all([...this.entries.keys()].map((modelId) => this.#stop(modelId)));
  }
}

module.exports = { TranscriberService };
