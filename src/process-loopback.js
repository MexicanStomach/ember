// Per-app call audio on Windows: the helper's `loopback-capture` captures only what the call app
// plays (WASAPI process loopback), so other sounds on the PC stay out of the recording. Ember falls
// back to Chromium's default-device loopback when the OS is too old, activation fails, or the
// capture stays silent while the app is audibly playing.
const os = require("node:os");
const { spawn } = require("node:child_process");

const MAGIC = Buffer.from("EMLP", "ascii");
const MINIMUM_BUILD = 20348;
const SILENT_PEAK = 0.0005; // below this a frame counts as silence
const SESSION_AUDIBLE_PEAK = 0.01;
const SILENT_FALLBACK_MS = 8000;
const SILENT_MESSAGE = "process loopback silent; using default device";

// Splits the helper's stdout into frames: "EMLP", uint32 LE sample count, float32 LE samples.
// Chunks may split anywhere, including inside the header. A count above maxSamples (2 s of audio
// at the capture rate; the helper sends ~10 ms frames) means the stream is out of step, so the
// parser rescans for the next magic instead of waiting for gigabytes that will never come.
class LoopbackFrameParser {
  constructor({ maxSamples = 2 * 48000 } = {}) {
    this.buffer = Buffer.alloc(0);
    this.maxSamples = maxSamples;
  }

  #resync() {
    // Skip to the next magic (or keep the last 3 bytes, which may start one).
    const next = this.buffer.indexOf(MAGIC, 1);
    this.buffer = next === -1 ? this.buffer.subarray(Math.max(0, this.buffer.length - 3)) : this.buffer.subarray(next);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const frames = [];
    for (;;) {
      if (this.buffer.length < 8) break;
      if (!this.buffer.subarray(0, 4).equals(MAGIC)) {
        this.#resync();
        continue;
      }
      const count = this.buffer.readUInt32LE(4);
      if (count > this.maxSamples) {
        this.#resync();
        continue;
      }
      const end = 8 + count * 4;
      if (this.buffer.length < end) break;
      const samples = new Float32Array(count);
      for (let index = 0; index < count; index++) samples[index] = this.buffer.readFloatLE(8 + index * 4);
      frames.push(samples);
      this.buffer = this.buffer.subarray(end);
    }
    return frames;
  }
}

function frameLevels(samples) {
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    sum += sample * sample;
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
  }
  return { rms: samples.length ? Math.sqrt(sum / samples.length) : 0, peak };
}

// Windows build number from os.release() ("10.0.26100"), or 0 when unknown.
function windowsBuild(release = os.release()) {
  const build = Number(String(release).split(".")[2]);
  return Number.isFinite(build) ? build : 0;
}

function processLoopbackSupported({ platform = process.platform, release = os.release() } = {}) {
  return platform === "win32" && windowsBuild(release) >= MINIMUM_BUILD;
}

function uniquePids(values) {
  return [...new Set((values || []).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))];
}

// The pids to capture for a detected call, from the latest AudioApps snapshot: the processes that
// own the call app's speaker sessions (a browser call: the browser's session-owning processes),
// else its microphone sessions. Null when there is no call or nothing to target.
function selectLoopbackTargets(apps, call) {
  if (!call?.bundleId || !Array.isArray(apps)) return null;
  const app = apps.find((item) => item?.bundleId === call.bundleId);
  if (!app) return null;
  const output = uniquePids(app.pids);
  const pids = output.length ? output : uniquePids(app.inputPids);
  return pids.length ? { bundleId: app.bundleId, pids } : null;
}

// Decides when to give up on process loopback. Feed it captured frame peaks and the target app's
// session peak from AudioApps; it reports a fallback once the capture has stayed silent for 8 s
// continuously while every AudioApps snapshot in that window showed the app audibly playing
// (peak > 0.01), or at once for an activation error or an unsupported OS. The window restarts
// whenever a snapshot shows the app quiet (the other side stopped talking) or a captured frame is
// audible, so pauses in the conversation never trigger a fallback.
class LoopbackFallbackMonitor {
  constructor({ silentMs = SILENT_FALLBACK_MS, silentPeak = SILENT_PEAK, audiblePeak = SESSION_AUDIBLE_PEAK } = {}) {
    this.silentMs = silentMs;
    this.silentPeak = silentPeak;
    this.audiblePeak = audiblePeak;
    this.capturedAudio = false;
    this.silentWhileAudibleSince = null;
    this.result = null;
  }

  // Captured audio: any sound resets the window.
  frame(peak, now = Date.now()) {
    if (this.result) return this.result;
    if (peak >= this.silentPeak) {
      this.capturedAudio = true;
      this.silentWhileAudibleSince = null;
      return null;
    }
    return this.check(now);
  }

  // The call app's loudest speaker session, from AudioApps (0 when it isn't playing). An audible
  // snapshot opens the window if none is open; a quiet one closes it.
  sessionPeak(peak, now = Date.now()) {
    if (this.result) return this.result;
    if (!(peak > this.audiblePeak)) {
      this.silentWhileAudibleSince = null;
      return null;
    }
    if (this.silentWhileAudibleSince === null) this.silentWhileAudibleSince = now;
    return this.check(now);
  }

  check(now = Date.now()) {
    if (this.result) return this.result;
    if (this.silentWhileAudibleSince !== null && now - this.silentWhileAudibleSince >= this.silentMs) {
      this.result = { fallback: true, reason: "silent", message: SILENT_MESSAGE };
    }
    return this.result;
  }

  activationFailed(message = "activation failed") {
    if (!this.result) this.result = { fallback: true, reason: "activation", message: `process loopback unavailable (${message}); using default device` };
    return this.result;
  }

  unsupported(build) {
    if (!this.result) this.result = { fallback: true, reason: "os", message: `process loopback needs Windows build ${MINIMUM_BUILD} (this is ${build}); using default device` };
    return this.result;
  }
}

/**
 * Runs `loopback-capture` for one recording. start() resolves once the helper reports it started
 * ({ mode: "process" }) or with { mode: "default", reason } when Ember should use the default
 * device. Afterwards onFrame gets Float32Array frames and onFallback is called at most once.
 */
class ProcessLoopbackCapture {
  constructor({ binaryPath, rate = 48000, spawnProcess = spawn, onFrame = () => {}, onFallback = () => {}, log = console, platform = process.platform, release = os.release(), startTimeoutMs = 8000, now = Date.now }) {
    Object.assign(this, { binaryPath, rate, spawnProcess, onFrame, onFallback, log, platform, release, startTimeoutMs, now });
    this.monitor = new LoopbackFallbackMonitor();
    this.child = null;
    this.target = null;
    this.stopped = false;
    this.fellBack = false;
  }

  async start(target) {
    if (!processLoopbackSupported({ platform: this.platform, release: this.release })) {
      return this.#default(this.monitor.unsupported(windowsBuild(this.release)), false);
    }
    if (!target?.pids?.length) return { mode: "default", reason: "no-target" };
    this.target = target;
    const parser = new LoopbackFrameParser({ maxSamples: 2 * this.rate });
    let stderr = "";
    let child;
    try {
      child = this.spawnProcess(this.binaryPath, ["loopback-capture", "--pids", target.pids.join(","), "--rate", String(this.rate)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return this.#default(this.monitor.activationFailed(error.message), false);
    }
    this.child = child;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.#kill();
        settle(this.#default(this.monitor.activationFailed("timed out"), false));
      }, this.startTimeoutMs);
      child.stdout.on("data", (chunk) => {
        for (const frame of parser.push(chunk)) {
          if (this.fellBack || this.stopped) continue;
          this.onFrame(frame);
          const result = this.monitor.frame(frameLevels(frame).peak, this.now());
          if (result) this.#default(result, true);
        }
      });
      let lineBuffer = "";
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
        lineBuffer += chunk.toString("utf8");
        let newline;
        while ((newline = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, newline).trim();
          lineBuffer = lineBuffer.slice(newline + 1);
          if (!line) continue;
          let message;
          try { message = JSON.parse(line); } catch { continue; }
          if (message.type === "started") {
            this.log.log?.(`Process loopback capturing pids ${message.pids.join(",")} (${target.bundleId || "call"})`);
            settle({ mode: "process", sampleRate: Number(message.rate) || this.rate, pids: message.pids });
          } else if (message.type === "error") {
            this.log.warn?.(`Process loopback couldn't capture pid ${message.pid}: ${message.message}`);
          } else if (message.type === "failed") {
            const result = message.reason === "os" ? this.monitor.unsupported(message.build) : this.monitor.activationFailed(message.message);
            settle(this.#default(result, false));
          }
        }
      });
      child.once("error", (error) => {
        if (this.child === child) this.child = null;
        const result = this.#default(this.monitor.activationFailed(error.message), settled);
        settle(result);
      });
      child.once("close", (code) => {
        if (this.child === child) this.child = null;
        if (this.stopped) return settle({ mode: "default", reason: "stopped" });
        const result = this.#default(this.monitor.activationFailed(stderr.trim().split("\n").pop() || `exited with ${code}`), settled);
        settle(result);
      });
    });
  }

  // From each AudioApps snapshot while capturing: the target app's speaker peak.
  updateApps(apps) {
    if (!this.child || this.fellBack || !this.target) return;
    const app = (apps || []).find((item) => item?.bundleId === this.target.bundleId);
    const result = this.monitor.sessionPeak(Number(app?.peak) || 0, this.now());
    if (result) this.#default(result, true);
  }

  // Switches to the default device: logs once, stops the helper, and (mid-recording) tells Ember.
  #default(result, notify) {
    if (this.fellBack) return { mode: "default", reason: result.reason };
    this.fellBack = true;
    this.log.log?.(result.message);
    this.#kill();
    if (notify && !this.stopped) this.onFallback(result);
    return { mode: "default", reason: result.reason, message: result.message };
  }

  #kill() {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }

  stop() {
    this.stopped = true;
    this.#kill();
  }
}

module.exports = {
  LoopbackFallbackMonitor,
  LoopbackFrameParser,
  MINIMUM_BUILD,
  ProcessLoopbackCapture,
  SILENT_MESSAGE,
  frameLevels,
  processLoopbackSupported,
  selectLoopbackTargets,
  windowsBuild,
};
