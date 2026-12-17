const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { SystemAudioSession } = require("../src/system-audio-session");

function fakeSender() {
  const sender = new EventEmitter();
  sender.sent = [];
  sender.destroyed = false;
  sender.isDestroyed = () => sender.destroyed;
  sender.send = (channel, value) => sender.sent.push([channel, value]);
  return sender;
}

// A capture whose start() resolves when the test says so; fallback() fires onFallback.
function fakeCaptures() {
  const made = [];
  const create = ({ onFrame, onFallback }) => {
    let resolveStart;
    const capture = {
      stopped: false,
      start: () => new Promise((resolve) => (resolveStart = resolve)),
      stop() {
        this.stopped = true;
      },
      finish: (value) => resolveStart(value),
      frame: (samples) => onFrame(samples),
      fallback: (result) => onFallback(result),
    };
    made.push(capture);
    return capture;
  };
  return { made, create };
}

const target = { bundleId: "windows:zoom", pids: [7] };

test("a fallback before the renderer is ready is queued and delivered on ready", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  const started = session.start(sender, target);
  made[0].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  assert.deepEqual(await started, { mode: "process", sampleRate: 48000, pids: [7] });
  made[0].fallback({ reason: "silent", message: "process loopback silent; using default device" });
  assert.deepEqual(sender.sent, [], "held until the recorder is listening");
  session.ready(sender);
  assert.deepEqual(sender.sent, [["system-audio:fallback", { reason: "silent", message: "process loopback silent; using default device" }]]);
  session.ready(sender);
  assert.equal(sender.sent.length, 1, "delivered once");
});

test("after ready a fallback is sent at once", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  const started = session.start(sender, target);
  session.ready(sender);
  made[0].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  made[0].fallback({ reason: "activation", message: "gone" });
  assert.deepEqual(sender.sent, [["system-audio:fallback", { reason: "activation", message: "gone" }]]);
});

test("frames go to the sender as bytes", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  const started = session.start(sender, target);
  made[0].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  made[0].frame(new Float32Array([0.5]));
  assert.equal(sender.sent[0][0], "system-audio:pcm");
  assert.equal(new Float32Array(new Uint8Array(sender.sent[0][1]).buffer)[0], 0.5);
});

test("one destroyed listener per webContents however many recordings, and it stops the capture", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  for (let index = 0; index < 5; index++) {
    const started = session.start(sender, target);
    made[index].finish({ mode: "process", sampleRate: 48000, pids: [7] });
    await started;
    session.stop();
  }
  assert.equal(sender.listenerCount("destroyed"), 1);
  assert.equal(sender.listenerCount("render-process-gone"), 1);
  const started = session.start(sender, target);
  made[5].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  sender.emit("destroyed");
  assert.equal(made[5].stopped, true);
});

test("the renderer crashing stops the capture", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  const started = session.start(sender, target);
  made[0].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  sender.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(made[0].stopped, true);
  assert.equal(session.capture, null);
});

test("stop() ends the capture (main's stopRecording path) and a new start replaces the old one", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const sender = fakeSender();
  let started = session.start(sender, target);
  made[0].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  started = session.start(sender, target);
  assert.equal(made[0].stopped, true, "a second start stops the first capture");
  made[1].finish({ mode: "process", sampleRate: 48000, pids: [7] });
  await started;
  session.stop();
  assert.equal(made[1].stopped, true);
  assert.equal(session.capture, null);
  // A stale capture's late fallback is ignored.
  made[0].fallback({ reason: "silent", message: "old" });
  session.ready(sender);
  assert.deepEqual(sender.sent, []);
});

test("a start that ends in the default device leaves nothing running", async () => {
  const { made, create } = fakeCaptures();
  const session = new SystemAudioSession({ createCapture: create });
  const started = session.start(fakeSender(), target);
  made[0].finish({ mode: "default", reason: "activation" });
  assert.deepEqual(await started, { mode: "default", reason: "activation" });
  assert.equal(session.capture, null);
});
