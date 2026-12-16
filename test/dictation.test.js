const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { DictationController, splitForTranscription } = require("../src/dictation");
const { DEFAULT_HOTKEY, HotkeyHelper, canPasteInto, deliveryFor, hotkeyLabel: nativeHotkeyLabel, normalizeHotkey } = require("../src/hotkey");
const hotkeyLabel = (hotkey) => nativeHotkeyLabel(hotkey, "darwin");
const { TranscriberService } = require("../src/transcriber-service");

test("labels hotkeys including fn, side-specific modifiers and special keys", () => {
  assert.equal(hotkeyLabel({ keyCode: null, modifiers: ["rightOption"] }), "Right ⌥");
  assert.equal(hotkeyLabel({ keyCode: null, modifiers: ["fn"] }), "fn");
  assert.equal(hotkeyLabel({ keyCode: null, modifiers: ["rightCommand", "fn"] }), "fn + Right ⌘");
  assert.equal(hotkeyLabel({ keyCode: 49, modifiers: ["leftOption", "leftControl"] }), "⌃⌥ Space");
  assert.equal(hotkeyLabel({ keyCode: 115, modifiers: [] }), "Home");
  assert.equal(hotkeyLabel({ keyCode: 114, modifiers: [] }), "Ins");
  assert.equal(hotkeyLabel({ keyCode: 117, modifiers: ["leftCommand"] }), "⌘ Del");
  assert.equal(hotkeyLabel({ keyCode: 116, modifiers: [] }), "Page Up");
  assert.equal(hotkeyLabel({ keyCode: 96, modifiers: ["fn"] }), "fn + F5");
  assert.equal(hotkeyLabel({ keyCode: 2, modifiers: ["leftCommand"], keyName: "d" }), "⌘ D");
  assert.deepEqual(normalizeHotkey(null), DEFAULT_HOTKEY);
  assert.deepEqual(normalizeHotkey({ keyCode: null, modifiers: ["bogus"] }), DEFAULT_HOTKEY);
});

test("pastes only into editable, non-password fields or known terminals", () => {
  assert.equal(canPasteInto({ editable: true, secure: false }), true);
  assert.equal(canPasteInto({ editable: true, secure: true }), false);
  assert.equal(canPasteInto({ editable: false, bundleId: "com.apple.finder" }), false);
  assert.equal(canPasteInto({ editable: false, bundleId: "com.googlecode.iterm2" }), true);
  assert.equal(canPasteInto(null), false);
});

test("pastes into Chromium and Electron apps but keeps a clipboard copy, since their focus info is unreliable", () => {
  assert.equal(deliveryFor({ editable: true, chromium: true }).mode, "paste");
  assert.equal(deliveryFor({ editable: false, chromium: true, focusFound: false, bundleId: "net.imput.helium" }).mode, "paste-and-copy");
  assert.equal(deliveryFor({ editable: false, chromium: true, secure: true }).mode, "copy");
  assert.equal(deliveryFor({ editable: false, chromium: false, focusFound: true, role: "AXOutline" }).mode, "copy");
});

test("Windows: copies instead of pasting into an elevated window, which blocks Ember's keystrokes", () => {
  assert.deepEqual(deliveryFor({ elevated: true, editable: true, secure: false, bundleId: "notepad" }), { mode: "copy", reason: "elevated" });
  assert.deepEqual(deliveryFor({ elevated: true, editable: false, secure: true, bundleId: "windowsterminal" }), { mode: "copy", reason: "elevated" });
  assert.equal(canPasteInto({ elevated: true, editable: true }), false);
  assert.equal(deliveryFor({ elevated: false, editable: true, secure: false }).mode, "paste");
});

test("Windows: pastes into terminals, with Shift+Insert for mintty and PuTTY", () => {
  assert.equal(deliveryFor({ bundleId: "windowsterminal", editable: true }).mode, "paste");
  for (const bundleId of ["windowsterminal", "wezterm-gui", "alacritty", "conhost", "cmd", "powershell", "pwsh", "kitty"]) {
    assert.deepEqual(deliveryFor({ bundleId, editable: false, secure: false }), { mode: "paste", pasteKeys: "ctrl+v" }, bundleId);
  }
  assert.deepEqual(deliveryFor({ bundleId: "mintty", editable: false, secure: false }), { mode: "paste", pasteKeys: "shift+insert" });
  assert.equal(deliveryFor({ bundleId: "putty", editable: false, secure: false }).pasteKeys, "shift+insert");
  assert.equal(deliveryFor({ bundleId: "putty", secure: true }).mode, "copy");
});

test("elevated target: the overlay says why the text was only copied", async () => {
  const h = harness({ focus: { elevated: true, editable: true, secure: false, app: "Notepad", bundleId: "notepad" } });
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(!h.calls.includes("paste"));
  assert.equal(h.clipboard(), "hello world");
  assert.equal(h.overlay.states.at(-1), "copied:Copied — this window is running as administrator, press Ctrl+V");
});

test("terminal paste sends the terminal's paste keys to the helper", async () => {
  const h = harness({ focus: { editable: false, secure: false, app: "mintty", bundleId: "mintty" } });
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(h.calls.includes("paste:shift+insert"));
});

test("Windows process names pick the same dictation style as their Mac apps", () => {
  const { styleFor } = require("../src/dictation-style");
  assert.equal(styleFor({ app: "ms-teams", bundleId: "ms-teams" }).name, "casual");
  assert.equal(styleFor({ app: "olk", bundleId: "olk" }).name, "formal");
  assert.equal(styleFor({ app: "WindowsTerminal", bundleId: "windowsterminal" }).name, "plain");
  assert.equal(styleFor({ app: "pwsh", bundleId: "pwsh" }).name, "plain");
});

test("splits long audio at quiet moments into pieces the Parakeet worker accepts", () => {
  const rate = 16000;
  const samples = new Float32Array(rate * 70).map((_, index) => 0.2 * Math.sin(index / 7));
  // Quiet gaps at 25 s and 52 s.
  samples.fill(0, rate * 25, rate * 25.5);
  samples.fill(0, rate * 52, rate * 52.5);
  const pieces = splitForTranscription(samples, { maxSeconds: 28 });
  assert.equal(pieces.length, 3);
  assert.ok(pieces.every((piece) => piece.length <= rate * 28));
  assert.equal(pieces.reduce((sum, piece) => sum + piece.length, 0), samples.length);
  assert.ok(Math.abs(pieces[0].length / rate - 25.25) < 0.3, `first cut at ${pieces[0].length / rate}s`);
});

function harness({ focus = { editable: true }, mode = "hold", text = "hello world", speech = 0.3, preflight, intercept, paste, writeFailures = 0 } = {}) {
  const helper = new EventEmitter();
  const calls = [];
  helper.setDictating = (active) => calls.push(`dictating:${active}`);
  helper.focus = async () => focus;
  helper.paste = async (keys) => {
    calls.push(keys ? `paste:${keys}` : "paste");
    if (paste) await paste();
  };
  let clipboard = "previous clipboard";
  const overlay = {
    states: [],
    show(state, message) {
      this.states.push(message ? `${state}:${message}` : state);
    },
    hide() {
      this.states.push("hidden");
    },
    startCapture: async () => calls.push("capture:start"),
    stopCapture: async () => {
      calls.push("capture:stop");
      return new Float32Array(16000).fill(speech);
    },
    cancelCapture: () => calls.push("capture:cancel"),
  };
  let now = 0;
  const pendingTimers = [];
  const timers = {
    setTimeout: (callback, delay) => {
      const timer = { callback, at: now + delay };
      pendingTimers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      const index = pendingTimers.indexOf(timer);
      if (index !== -1) pendingTimers.splice(index, 1);
    },
  };
  const advance = (ms) => {
    now += ms;
    for (const timer of [...pendingTimers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= now) {
        timers.clearTimeout(timer);
        timer.callback();
      }
    }
  };
  const controller = new DictationController({
    helper,
    overlay,
    transcribe: async () => text,
    intercept,
    clipboard: {
      snapshot: () => ({ text: clipboard }),
      writeText: (value) => {
        // A clipboard held open by another app ignores the write.
        if (writeFailures > 0) {
          writeFailures -= 1;
          return;
        }
        clipboard = value;
      },
      readText: () => clipboard,
      restore: (snapshot) => {
        calls.push("restore");
        clipboard = snapshot.text;
      },
    },
    getSettings: () => ({ dictationMode: mode }),
    preflight,
    now: () => now,
    timers,
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { helper, controller, overlay, calls, advance, settle, clipboard: () => clipboard };
}

test("hold to talk: pastes into a text field and restores the previous clipboard", async () => {
  const h = harness();
  h.helper.emit("down");
  await h.settle();
  h.advance(200);
  assert.deepEqual(h.overlay.states, ["listening"]);
  h.advance(800);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.deepEqual(h.calls, ["dictating:true", "capture:start", "capture:stop", "paste", "dictating:false"]);
  assert.deepEqual(h.overlay.states, ["listening", "transcribing", "pasted:Pasted"]);
  assert.equal(h.clipboard(), "hello world");
  // Slow apps read the clipboard well after the paste keystroke, so the restore waits 1.5 s.
  h.advance(1400);
  assert.equal(h.clipboard(), "hello world");
  h.advance(100);
  assert.equal(h.clipboard(), "previous clipboard");
  assert.equal(h.controller.lastText, "hello world");
  assert.equal(h.controller.state, "idle");
});

test("two dictations inside the restore window still give back the original clipboard", async () => {
  const h = harness();
  await h.controller.deliver("first thought", { editable: true });
  assert.equal(h.clipboard(), "first thought");
  h.advance(800);
  await h.controller.deliver("second thought", { editable: true });
  assert.equal(h.clipboard(), "second thought");
  // The first restore is cancelled; the one restore comes 1.5 s after the last paste.
  h.advance(1400);
  assert.equal(h.clipboard(), "second thought");
  h.advance(100);
  assert.equal(h.clipboard(), "previous clipboard");
  h.advance(5000);
  assert.equal(h.calls.filter((call) => call === "restore").length, 1);
  assert.equal(h.clipboard(), "previous clipboard");
});

async function dictate(h, { settles = 5 } = {}) {
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < settles; index += 1) await h.settle();
}

test("a rejected paste falls back to the clipboard without restoring the old contents", async () => {
  const h = harness({
    paste: async () => {
      throw new Error("Windows blocked input into the foreground app.");
    },
  });
  const errors = [];
  const results = [];
  h.controller.on("error", (error) => errors.push(error));
  h.controller.on("result", (result) => results.push(result));
  await dictate(h);
  assert.ok(h.calls.includes("paste"));
  assert.equal(h.overlay.states.at(-1), "copied:Copied — press Ctrl+V");
  assert.equal(h.controller.state, "idle");
  assert.deepEqual(errors, []);
  assert.equal(results[0].pasted, false);
  h.advance(5000);
  assert.ok(!h.calls.includes("restore"));
  assert.equal(h.clipboard(), "hello world");
});

test("retries a clipboard write that didn't take, then falls back to copy messaging", async () => {
  const retried = harness({ writeFailures: 1 });
  await dictate(retried);
  retried.advance(50);
  for (let index = 0; index < 5; index += 1) await retried.settle();
  assert.ok(retried.calls.includes("paste"));
  assert.equal(retried.overlay.states.at(-1), "pasted:Pasted");

  const failed = harness({ writeFailures: 2 });
  await dictate(failed);
  failed.advance(50);
  for (let index = 0; index < 5; index += 1) await failed.settle();
  assert.ok(!failed.calls.includes("paste"), "never paste whatever else is on the clipboard");
  assert.equal(failed.overlay.states.at(-1), "copied:Copied — press Ctrl+V");
  failed.advance(5000);
  assert.ok(!failed.calls.includes("restore"));
});

test("copies to the clipboard when no text field is focused", async () => {
  const h = harness({ focus: { editable: false, bundleId: "com.apple.finder" } });
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(!h.calls.includes("paste"));
  assert.equal(h.clipboard(), "hello world");
  assert.ok(h.overlay.states.includes("copied:Copied to clipboard"));
  h.advance(1000);
  assert.equal(h.clipboard(), "hello world");
});

test("ignores accidental taps and cancels when the hotkey is used for a shortcut", async () => {
  const tap = harness();
  tap.helper.emit("down");
  await tap.settle();
  tap.advance(120);
  tap.helper.emit("up");
  await tap.settle();
  assert.ok(tap.calls.includes("capture:cancel"));
  assert.ok(!tap.calls.includes("capture:stop"));
  assert.equal(tap.controller.state, "idle");

  const shortcut = harness();
  shortcut.helper.emit("down");
  await shortcut.settle();
  shortcut.advance(500);
  shortcut.helper.emit("cancel");
  await shortcut.settle();
  assert.ok(shortcut.calls.includes("capture:cancel"));
  assert.equal(shortcut.overlay.states.at(-1), "hidden");
});

test("toggle mode starts on one press and inserts on the next; Esc cancels", async () => {
  const h = harness({ mode: "toggle" });
  h.helper.emit("down");
  await h.settle();
  h.helper.emit("up");
  h.advance(3000);
  assert.equal(h.controller.state, "listening");
  h.helper.emit("down");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(h.calls.includes("paste"));

  const escape = harness({ mode: "toggle" });
  escape.helper.emit("down");
  await escape.settle();
  escape.helper.emit("up");
  escape.advance(2000);
  escape.helper.emit("escape");
  assert.equal(escape.controller.state, "idle");
  assert.equal(escape.overlay.states.at(-1), "cancelled:Cancelled");
});

test("leaves the text on the clipboard after pasting into a Chromium app", async () => {
  const h = harness({ focus: { editable: false, chromium: true, focusFound: false, bundleId: "com.tinyspeck.slackmacgap" } });
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(h.calls.includes("paste"));
  assert.ok(h.overlay.states.includes("pasted:Pasted · also on clipboard"));
  h.advance(1000);
  assert.equal(h.clipboard(), "hello world");
});

test("reports silence and missing models instead of pasting", async () => {
  const silent = harness({ speech: 0 });
  silent.helper.emit("down");
  await silent.settle();
  silent.advance(1000);
  silent.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await silent.settle();
  assert.equal(silent.overlay.states.at(-1), "empty:No speech heard");
  assert.ok(!silent.calls.includes("paste"));

  const noModel = harness({ preflight: () => "No transcription model is installed." });
  noModel.helper.emit("down");
  await noModel.settle();
  assert.deepEqual(noModel.overlay.states, ["error:No transcription model is installed."]);
  assert.ok(!noModel.calls.includes("capture:start"));
});

test("shares one warm transcriber between users and stops it when no longer needed", async () => {
  const created = [];
  const service = new TranscriberService({
    createTranscriber: (model) => {
      const transcriber = {
        model: model.id,
        child: null,
        stopped: false,
        start: async () => {
          transcriber.child = {};
        },
        stop: async () => {
          transcriber.stopped = true;
          transcriber.child = null;
        },
      };
      created.push(transcriber);
      return transcriber;
    },
  });
  const phonon = { id: "phonon" };
  const parakeet = { id: "parakeet" };

  await service.keepWarm(phonon);
  const meeting = await service.acquire(phonon);
  const dictation = await service.acquire(phonon);
  assert.equal(meeting, dictation);
  assert.equal(created.length, 1);
  await service.release(phonon);
  await service.release(phonon);
  assert.equal(created[0].stopped, false, "warm model stays loaded");

  await service.keepWarm(parakeet);
  assert.equal(created[0].stopped, true, "previous warm model is unloaded");
  await service.keepWarm(null);
  assert.equal(created[1].stopped, true);

  const cold = await service.acquire(phonon);
  cold.child = null; // the process crashed
  await service.release(phonon);
  const restarted = await service.acquire(phonon);
  assert.notEqual(restarted, cold);
  await service.stopAll();
});

test("talks to the native helper over JSON lines", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill() {} });
  const helper = new HotkeyHelper({ binaryPath: "/fake", spawnImpl: () => child });
  helper.start();
  const sent = [];
  stdin.on("data", (chunk) => sent.push(...chunk.toString().trim().split("\n").map((line) => JSON.parse(line))));

  helper.setHotkey({ keyCode: 115, modifiers: [] });
  const events = [];
  helper.on("down", () => events.push("down"));
  stdout.write('{"event":"down"}\n{"event":"status","accessibility":true,"tap":true}\n');
  const focus = helper.focus();
  await new Promise((resolve) => setImmediate(resolve));
  const focusCommand = sent.find((command) => command.cmd === "focus");
  stdout.write(`{"event":"focus","id":${focusCommand.id},"editable":true,"bundleId":"com.apple.Notes"}\n`);
  assert.equal((await focus).bundleId, "com.apple.Notes");

  const capture = helper.capture();
  stdout.write('{"event":"captured","keyCode":null,"modifiers":["fn"]}\n');
  assert.deepEqual(await capture, { keyCode: null, modifiers: ["fn"] });

  assert.deepEqual(events, ["down"]);
  assert.deepEqual(helper.status, { accessibility: true, tap: true });
  assert.deepEqual(sent[0], { cmd: "setHotkey", hotkey: { keyCode: 115, modifiers: [] }, name: "dictate" });
  const denied = helper.paste();
  await new Promise((resolve) => setImmediate(resolve));
  const pasteCommand = sent.find((command) => command.cmd === "paste");
  stdout.write(`${JSON.stringify({ id: pasteCommand.id, ok: false, error: "Windows blocked input" })}\n`);
  await assert.rejects(denied, /Windows blocked input/);
  helper.stop();
});

test("during a call, a dictated action item goes into the call's notes instead of being pasted", async () => {
  const lines = [];
  const { callNoteCommand } = require("../src/call-notes");
  const intercept = async (spoken) => {
    const command = callNoteCommand(spoken);
    if (!command) return null;
    lines.push(command.line);
    return "Action item added to the call";
  };
  const h = harness({ text: "Action item, Priya sends the pricing deck by Friday.", intercept });
  h.helper.emit("down");
  await h.settle();
  h.advance(1000);
  h.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await h.settle();
  assert.ok(!h.calls.includes("paste"));
  assert.equal(h.clipboard(), "previous clipboard");
  assert.deepEqual(lines, ["Action item: Priya sends the pricing deck by Friday"]);
  assert.equal(h.overlay.states.at(-1), "pasted:Action item added to the call");
  assert.equal(h.controller.state, "idle");

  const plain = harness({ text: "see you tomorrow", intercept });
  plain.helper.emit("down");
  await plain.settle();
  plain.advance(1000);
  plain.helper.emit("up");
  for (let index = 0; index < 5; index += 1) await plain.settle();
  assert.ok(plain.calls.includes("paste"));
});

test("Windows shortcut labels and defaults use Windows keys without reserved Win-key chords", () => {
  const { defaultHotkeys } = require("../src/default-hotkeys");
  const defaults = defaultHotkeys("win32");
  assert.equal(nativeHotkeyLabel(defaults.dictate, "win32"), "Right Ctrl");
  assert.equal(nativeHotkeyLabel(defaults.record, "win32"), "Ctrl + Alt + R");
  assert.equal(nativeHotkeyLabel({ keyCode: 51, modifiers: ["leftControl"] }, "win32"), "Ctrl + Backspace");
  const shortcuts = Object.values(defaults).map((shortcut) => JSON.stringify(shortcut));
  assert.equal(new Set(shortcuts).size, shortcuts.length);
  assert.ok(Object.values(defaults).every((shortcut) => !shortcut.modifiers.some((modifier) => modifier.includes("Command"))));
});

function fakeTimers() {
  let now = 0;
  const pending = [];
  return {
    setTimeout(callback, delay) {
      const timer = { callback, at: now + delay, unref() {} };
      pending.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const index = pending.indexOf(timer);
      if (index !== -1) pending.splice(index, 1);
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = pending.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        this.clearTimeout(next);
        next.callback();
      }
      now = until;
    },
    delays: () => pending.map((timer) => timer.at - now),
  };
}

function fakeHelperChild() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  child.sent = [];
  child.stdin.on("data", (chunk) => child.sent.push(...chunk.toString().trim().split("\n").map((line) => JSON.parse(line))));
  return child;
}

test("restarts a crashing hotkey helper with backoff and reports it unavailable after 5 failures", async () => {
  const timers = fakeTimers();
  const children = [];
  const helper = new HotkeyHelper({ binaryPath: "/fake", spawnImpl: () => children[children.push(fakeHelperChild()) - 1], timers });
  helper.on("error", () => {});
  const statuses = [];
  helper.on("status", () => statuses.push({ ...helper.status }));
  helper.start();
  helper.setDictating(true);
  const waits = [];
  for (let failure = 1; failure <= 6; failure += 1) {
    const count = children.length;
    children.at(-1).emit("close", 1);
    const delay = Math.min(...timers.delays().filter((value) => value < 60000));
    waits.push(delay);
    timers.advance(delay - 1);
    assert.equal(children.length, count, "doesn't restart early");
    timers.advance(1);
    assert.equal(children.length, count + 1);
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 30000, 30000]);
  assert.equal(helper.status.tap, false);
  assert.equal(helper.status.message, "Dictation hotkey unavailable — restart Ember");
  assert.equal(statuses.at(-1).tap, false);
  // A helper status line doesn't hide the problem until the helper has stayed up.
  children.at(-1).stdout.write('{"event":"status","accessibility":true,"tap":true}\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(helper.status.tap, false);
  // The dictation state is re-sent to every restarted helper.
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(children.at(-1).sent.some((command) => command.cmd === "setDictating" && command.active === true));

  // Sixty seconds of uptime clears the failure count.
  timers.advance(60000);
  assert.equal(helper.status.tap, true);
  assert.equal(helper.status.message, undefined);
  children.at(-1).emit("close", 1);
  assert.equal(Math.min(...timers.delays()), 1000);
  helper.stop();
  timers.advance(120000);
  assert.equal(children.length, 7, "no restart after stop");
});

test("a hung Parakeet transcription times out and kills the worker", async () => {
  const { LiveParakeetTranscriber } = require("../src/live-transcription");
  const timers = fakeTimers();
  let killed = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      killed += 1;
      setImmediate(() => child.emit("close", null));
    },
  });
  child.stdin.resume();
  const transcriber = new LiveParakeetTranscriber({ app: { isPackaged: false, getAppPath: () => "/ember" }, modelPath: "/model", spawnImpl: () => child, timers });
  let exits = 0;
  transcriber.onExit = () => {
    exits += 1;
  };
  const started = transcriber.start();
  child.stdout.write('{"ready":true}\n');
  await started;

  // Ten seconds of audio: the limit is max(20 s, 3 × audio length) = 30 s.
  const result = transcriber.transcribe(new Float32Array(16000 * 10));
  const rejected = assert.rejects(result, /Transcription timed out/);
  await new Promise((resolve) => setImmediate(resolve));
  timers.advance(29999);
  assert.equal(killed, 0);
  timers.advance(1);
  await rejected;
  assert.equal(killed, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(exits, 1, "the service hears that the worker is gone");

  // Short clips still get 20 s.
  const second = new LiveParakeetTranscriber({ app: { isPackaged: false, getAppPath: () => "/ember" }, modelPath: "/model", spawnImpl: () => child, timers });
  second.child = child;
  const quick = second.transcribe(new Float32Array(1600));
  const quickRejected = assert.rejects(quick, /Transcription timed out/);
  await new Promise((resolve) => setImmediate(resolve));
  timers.advance(19999);
  assert.equal(killed, 1);
  timers.advance(1);
  await quickRejected;
});

test("a meeting's transcriber that timed out is re-acquired so the next segment still transcribes", async () => {
  const { LiveParakeetTranscriber } = require("../src/live-transcription");
  const timers = fakeTimers();
  const children = [];
  // A fake Parakeet worker: the first one hangs on its first clip, later ones answer.
  const spawnWorker = () => {
    const hangs = children.length === 0;
    let buffer = Buffer.alloc(0);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        setImmediate(() => child.emit("close", null));
      },
    });
    child.stdin.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const id = buffer.readUInt32LE(0);
        const bytes = 8 + buffer.readUInt32LE(4) * 4;
        if (buffer.length < bytes) return;
        buffer = buffer.subarray(bytes);
        if (!hangs) child.stdout.write(`${JSON.stringify({ id, text: "still here" })}\n`);
      }
    });
    child.stdin.on("finish", () => setImmediate(() => child.emit("close", 0)));
    children.push(child);
    setImmediate(() => child.stdout.write('{"ready":true}\n'));
    return child;
  };
  const app = { isPackaged: false, getAppPath: () => "/ember" };
  const service = new TranscriberService({
    createTranscriber: () => new LiveParakeetTranscriber({ app, modelPath: "/model", spawnImpl: spawnWorker, timers }),
  });
  const model = { id: "parakeet" };
  let transcriber = await service.acquire(model);

  const hung = assert.rejects(transcriber.transcribe(new Float32Array(1600)), /Transcription timed out/);
  await new Promise((resolve) => setImmediate(resolve));
  timers.advance(20000);
  await hung;
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(transcriber.transcribe(new Float32Array(1600)), /not running/);

  transcriber = await service.ensureRunning(model, transcriber);
  assert.equal(children.length, 2, "a fresh worker was started");
  assert.equal(await transcriber.transcribe(new Float32Array(1600)), "still here");
  assert.equal(await service.ensureRunning(model, transcriber), transcriber, "a running transcriber is kept");
  await service.release(model);
  await service.stopAll();
});

test("restarts the warm dictation model as soon as its worker exits", async () => {
  const created = [];
  const service = new TranscriberService({
    createTranscriber: (model) => {
      const transcriber = {
        model: model.id,
        child: null,
        stopped: false,
        start: async () => {
          transcriber.child = {};
        },
        stop: async () => {
          transcriber.stopped = true;
          transcriber.child = null;
        },
      };
      created.push(transcriber);
      return transcriber;
    },
  });
  const parakeet = { id: "parakeet" };
  const loading = [];
  service.on("loading", (model) => loading.push(model.id));
  await service.keepWarm(parakeet);
  assert.equal(created.length, 1);
  assert.equal(service.isLoading(parakeet), false);

  created[0].child = null;
  created[0].onExit();
  assert.equal(created.length, 2, "restarted right away, not on the next press");
  assert.deepEqual(loading, ["parakeet"]);
  assert.equal(service.isLoading(parakeet), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.isLoading(parakeet), false);
  assert.equal(await service.acquire(parakeet), created[1]);
  await service.release(parakeet);

  // A model that isn't kept warm isn't restarted.
  const meeting = { id: "meeting" };
  await service.acquire(meeting);
  created.at(-1).child = null;
  created.at(-1).onExit();
  assert.equal(created.length, 3);
  await service.stopAll();
});
