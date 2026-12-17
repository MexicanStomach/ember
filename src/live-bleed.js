// On laptop speakers the microphone hears the other side of the call, and that copy comes back as
// a line from you. Echo cancellation can't remove it on Windows: Chromium only cancels audio it
// plays itself, and the call is playing from Zoom, Teams or a browser. So a line from your
// microphone that says the same thing as a line from the call at the same moment is dropped.
//
// Lines arrive in transcription order, and the call's copy can come after yours, so a microphone
// line waits until the call's lines for that moment are in (or HOLD_MS passes).

const MATCH_WINDOW_MS = 2500;
const HOLD_MS = 8000;
const KEEP_SYSTEM_MS = 60000;

function words(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .match(/[\p{L}\p{N}]+/gu) || [];
}

/** True when the microphone line is mostly the call's line: 60% of the shorter one's words shared. */
function sameSpeech(micText, systemText) {
  const mic = words(micText);
  const system = new Set(words(systemText));
  if (!mic.length || !system.size) return false;
  const shared = new Set(mic.filter((word) => system.has(word))).size;
  const shorter = Math.min(new Set(mic).size, system.size);
  if (shorter <= 2) return shared === shorter && mic.join(" ") === words(systemText).join(" ");
  return shared / shorter >= 0.6;
}

const overlaps = (a, b, slack) => a.startedAt <= b.endedAt + slack && b.startedAt <= a.endedAt + slack;

class LiveBleedFilter {
  /**
   * @param {{ emit: (segment: object) => void, drop?: (segment: object) => void, timers?: { setTimeout: Function, clearTimeout: Function }, now?: () => number }} options
   */
  constructor({ emit, drop = () => {}, timers = globalThis, now = Date.now }) {
    this.emit = emit;
    this.drop = drop;
    this.timers = timers;
    this.now = now;
    this.system = []; // recent call lines: { text, startedAt, endedAt }
    this.waiting = new Set(); // call audio queued for transcription: { startedAt, endedAt }
    this.held = []; // microphone lines waiting on those: { segment, timer }
  }

  /** Call audio was queued; microphone lines from the same moment wait for its text. */
  systemQueued(span) {
    const entry = { startedAt: Number(span.startedAt) || 0, endedAt: Number(span.endedAt) || 0 };
    this.waiting.add(entry);
    return () => {
      this.waiting.delete(entry);
      this.#review();
    };
  }

  /** A line from the call: it's shown at once, and remembered to compare your lines with. */
  addSystem(segment) {
    this.system.push({ text: segment.text, startedAt: Number(segment.startedAt) || 0, endedAt: Number(segment.endedAt) || 0 });
    const cutoff = (Number(segment.endedAt) || this.now()) - KEEP_SYSTEM_MS;
    this.system = this.system.filter((line) => line.endedAt >= cutoff);
    this.emit(segment);
    this.#review();
  }

  /** A line from your microphone: shown when it isn't the call's audio heard through the speakers. */
  addMicrophone(segment) {
    if (this.#isBleed(segment)) {
      this.drop(segment);
      return;
    }
    if (!this.#waitingFor(segment)) {
      this.emit(segment);
      return;
    }
    const item = { segment, timer: null };
    item.timer = this.timers.setTimeout(() => this.#release(item), HOLD_MS);
    this.held.push(item);
  }

  /** Lets every held line through, e.g. when the call ends. */
  flush() {
    for (const item of [...this.held]) this.#release(item);
  }

  #isBleed(segment) {
    const span = { startedAt: Number(segment.startedAt) || 0, endedAt: Number(segment.endedAt) || 0 };
    return this.system.some((line) => overlaps(span, line, MATCH_WINDOW_MS) && sameSpeech(segment.text, line.text));
  }

  #waitingFor(segment) {
    const span = { startedAt: Number(segment.startedAt) || 0, endedAt: Number(segment.endedAt) || 0 };
    return [...this.waiting].some((queued) => overlaps(span, queued, MATCH_WINDOW_MS));
  }

  #release(item) {
    const index = this.held.indexOf(item);
    if (index < 0) return;
    this.held.splice(index, 1);
    this.timers.clearTimeout(item.timer);
    if (this.#isBleed(item.segment)) this.drop(item.segment);
    else this.emit(item.segment);
  }

  #review() {
    for (const item of [...this.held]) {
      if (this.#isBleed(item.segment) || !this.#waitingFor(item.segment)) this.#release(item);
    }
  }
}

module.exports = { LiveBleedFilter, sameSpeech };
