// The main process's side of per-app call audio: one process-loopback capture at a time for the
// recorder window. Frames go to the renderer over IPC. A fallback (silence while the app plays, or
// the helper failing) is held until the renderer says it is listening (system-audio:ready), so one
// that fires while the recorder is still building its audio graph isn't lost. The capture stops
// when the recording stops, a new one starts, or the renderer goes away (destroyed or crashed).

class SystemAudioSession {
  constructor({ createCapture }) {
    this.createCapture = createCapture;
    this.capture = null;
    this.sender = null;
    this.isReady = false;
    this.pending = null;
    this.watched = new WeakSet();
  }

  async start(sender, target) {
    this.stop();
    this.#watch(sender);
    const capture = this.createCapture({
      onFrame: (samples) => {
        if (this.capture === capture && !sender.isDestroyed()) sender.send("system-audio:pcm", Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
      },
      onFallback: (result) => {
        if (this.capture !== capture) return;
        this.capture = null;
        this.#deliver({ reason: result.reason, message: result.message });
      },
    });
    this.capture = capture;
    this.sender = sender;
    this.isReady = false;
    this.pending = null;
    const result = await capture.start(target);
    if (result.mode !== "process" && this.capture === capture) this.capture = null;
    return result;
  }

  // The recorder has installed its fallback handler: send anything held back.
  ready(sender) {
    if (sender !== this.sender) return;
    this.isReady = true;
    const pending = this.pending;
    this.pending = null;
    if (pending) this.#send(pending);
  }

  updateApps(apps) {
    this.capture?.updateApps?.(apps);
  }

  stop() {
    const capture = this.capture;
    this.capture = null;
    this.pending = null;
    capture?.stop();
  }

  #deliver(result) {
    if (this.isReady) this.#send(result);
    else this.pending = result;
  }

  #send(result) {
    const sender = this.sender;
    if (sender && !sender.isDestroyed()) sender.send("system-audio:fallback", result);
  }

  // One pair of listeners per webContents, however many recordings it makes.
  #watch(sender) {
    if (this.watched.has(sender)) return;
    this.watched.add(sender);
    const gone = () => {
      if (this.sender !== sender) return;
      this.stop();
      this.sender = null;
    };
    sender.on("destroyed", gone);
    sender.on("render-process-gone", gone);
  }
}

module.exports = { SystemAudioSession };
