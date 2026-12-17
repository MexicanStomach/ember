const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  LoopbackFallbackMonitor,
  LoopbackFrameParser,
  ProcessLoopbackCapture,
  SILENT_MESSAGE,
  processLoopbackSupported,
  selectLoopbackTargets,
  windowsBuild,
} = require("../src/process-loopback");
const { CallTracker } = require("../src/call-detection");

function frame(samples) {
  const buffer = Buffer.alloc(8 + samples.length * 4);
  buffer.write("EMLP", 0, "ascii");
  buffer.writeUInt32LE(samples.length, 4);
  samples.forEach((sample, index) => buffer.writeFloatLE(sample, 8 + index * 4));
  return buffer;
}

test("parses EMLP frames, including frames split across chunks anywhere", () => {
  const stream = Buffer.concat([frame([0.5, -0.25]), frame([]), frame([0.125, 0.75, -1])]);
  for (let split = 0; split <= stream.length; split++) {
    const parser = new LoopbackFrameParser();
    const frames = [...parser.push(stream.subarray(0, split)), ...parser.push(stream.subarray(split))];
    assert.deepEqual(frames.map((item) => [...item]), [[0.5, -0.25], [], [0.125, 0.75, -1]], `split at ${split}`);
  }
  const parser = new LoopbackFrameParser();
  const bytewise = [];
  for (const byte of stream) bytewise.push(...parser.push(Buffer.from([byte])));
  assert.equal(bytewise.length, 3);
});

test("skips garbage before a frame and keeps a partial magic for the next chunk", () => {
  const parser = new LoopbackFrameParser();
  assert.deepEqual(parser.push(Buffer.from("noiseEM")), []);
  const frames = parser.push(Buffer.concat([Buffer.from("LP"), frame([0.5]).subarray(4)]));
  assert.deepEqual(frames.map((item) => [...item]), [[0.5]]);
});

test("a corrupted sample count is treated as desync: the parser rescans for the next magic", () => {
  const parser = new LoopbackFrameParser({ maxSamples: 96000 });
  const corrupt = frame([0.1, 0.2]);
  corrupt.writeUInt32LE(0x7fffffff, 4); // a count no real frame has: would stall the parser forever
  const frames = parser.push(Buffer.concat([corrupt, frame([0.5, -0.5]), frame([0.25])]));
  assert.deepEqual(frames.map((item) => [...item]), [[0.5, -0.5], [0.25]]);

  // Just over 2 s at 48 kHz is desync too; exactly the maximum is accepted.
  const over = new LoopbackFrameParser({ maxSamples: 96000 });
  const header = Buffer.alloc(8);
  header.write("EMLP", 0, "ascii");
  header.writeUInt32LE(96001, 4);
  assert.deepEqual(over.push(Buffer.concat([header, frame([0.75])])).map((item) => [...item]), [[0.75]]);
  const max = new LoopbackFrameParser({ maxSamples: 4 });
  assert.deepEqual(max.push(frame([1, 2, 3, 4])).map((item) => item.length), [4]);
  assert.deepEqual(max.push(Buffer.concat([frame([1, 2, 3, 4, 5]), frame([6])])).map((item) => [...item]), [[6]]);
});

test("targets the session-owning pids of the detected call app", () => {
  const apps = [
    { bundleId: "windows:chrome", name: "chrome", input: true, output: true, titles: ["Meet - abc-defg-hij - Google Chrome"], pids: [8120, 9004], inputPids: [9004], peak: 0.2 },
    { bundleId: "windows:ms-teams", name: "ms-teams", input: true, output: true, titles: [], pids: [5100], inputPids: [5100, 5200], peak: 0.3 },
    { bundleId: "windows:spotify", name: "spotify", input: false, output: true, titles: [], pids: [700], inputPids: [], peak: 0.5 },
  ];
  const teams = new CallTracker().update(apps.slice(1));
  assert.deepEqual(selectLoopbackTargets(apps, teams), { bundleId: "windows:ms-teams", pids: [5100] });

  const meet = new CallTracker().update(apps);
  assert.equal(meet.browser, true);
  assert.deepEqual(selectLoopbackTargets(apps, meet), { bundleId: "windows:chrome", pids: [8120, 9004] }, "browser call: the browser's session owners");

  // No speaker session yet: the microphone session owners (and their process trees) instead.
  assert.deepEqual(selectLoopbackTargets([{ ...apps[1], output: false, pids: [] }], teams), { bundleId: "windows:ms-teams", pids: [5100, 5200] });
  assert.equal(selectLoopbackTargets(apps, null), null, "no call: default device");
  assert.equal(selectLoopbackTargets([apps[2]], teams), null, "call app missing from the snapshot");
  assert.equal(selectLoopbackTargets([{ bundleId: "windows:ms-teams", input: true }], teams), null, "older helper without pids");
});

test("falls back after 8 s of captured silence while the app is audibly playing", () => {
  const monitor = new LoopbackFallbackMonitor();
  assert.equal(monitor.frame(0, 0), null);
  assert.equal(monitor.sessionPeak(0.005, 500), null, "app quiet: no timer");
  assert.equal(monitor.frame(0, 4000), null);
  assert.equal(monitor.sessionPeak(0.2, 5000), null, "app audible, capture silent: timer starts");
  for (let now = 6000; now < 13000; now += 1000) {
    assert.equal(monitor.sessionPeak(0.2, now), null, `still audible at ${now}`);
    assert.equal(monitor.frame(0, now + 500), null);
  }
  const result = monitor.frame(0, 13000);
  assert.deepEqual(result, { fallback: true, reason: "silent", message: SILENT_MESSAGE });
  assert.equal(SILENT_MESSAGE, "process loopback silent; using default device");
  assert.equal(monitor.frame(0.5, 14000), result, "the decision sticks");
});

test("the app going quiet resets the window: an audible app, then 10 s of quiet, never falls back", () => {
  const monitor = new LoopbackFallbackMonitor();
  monitor.sessionPeak(0.3, 0);
  assert.equal(monitor.frame(0.2, 500), null, "captured sound while the app talks");
  assert.equal(monitor.sessionPeak(0.3, 1000), null);
  for (let now = 2000; now <= 12000; now += 500) {
    assert.equal(monitor.sessionPeak(0.004, now), null, `app quiet at ${now}`);
    assert.equal(monitor.frame(0, now + 250), null, `captured silence at ${now + 250}`);
  }
});

test("intermittent app audio: the window restarts at every quiet snapshot", () => {
  const monitor = new LoopbackFallbackMonitor();
  // 6 s audible, 1 s quiet, repeated: capture silent throughout, but never 8 s of continuous audio.
  for (let cycle = 0; cycle < 6; cycle++) {
    const start = cycle * 7000;
    for (let now = start; now < start + 6000; now += 500) {
      assert.equal(monitor.sessionPeak(0.2, now), null, `audible at ${now}`);
      assert.equal(monitor.frame(0, now + 250), null);
    }
    assert.equal(monitor.sessionPeak(0.01, start + 6000), null, "0.01 counts as quiet");
    assert.equal(monitor.frame(0, start + 6500), null);
  }
  // Then the app stays audible for 8 s with a silent capture: fall back.
  for (let now = 42000; now < 50000; now += 500) assert.equal(monitor.sessionPeak(0.2, now), null);
  assert.equal(monitor.sessionPeak(0.2, 50000).reason, "silent");
});

test("captured sound resets the silence timer", () => {
  const monitor = new LoopbackFallbackMonitor();
  monitor.sessionPeak(0.3, 0);
  assert.equal(monitor.frame(0.2, 7000), null);
  assert.equal(monitor.frame(0, 9000), null, "timer cleared by the sound at 7 s");
  monitor.sessionPeak(0.3, 9500);
  assert.equal(monitor.frame(0, 17000), null);
  assert.equal(monitor.frame(0, 17500).reason, "silent");
});

test("silence while the app plays nothing never falls back", () => {
  const monitor = new LoopbackFallbackMonitor();
  for (let now = 0; now < 60000; now += 500) {
    assert.equal(monitor.frame(0, now), null);
    assert.equal(monitor.sessionPeak(0.01, now), null, "0.01 is not above the threshold");
  }
});

test("activation errors and old Windows builds fall back at once", () => {
  assert.equal(new LoopbackFallbackMonitor().activationFailed("0x80070005").reason, "activation");
  assert.equal(new LoopbackFallbackMonitor().unsupported(19045).reason, "os");
  assert.equal(windowsBuild("10.0.26300"), 26300);
  assert.equal(windowsBuild("nonsense"), 0);
  assert.equal(processLoopbackSupported({ platform: "win32", release: "10.0.20348" }), true);
  assert.equal(processLoopbackSupported({ platform: "win32", release: "10.0.19045" }), false);
  assert.equal(processLoopbackSupported({ platform: "darwin", release: "24.0.0" }), false);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    setImmediate(() => child.emit("close", 1));
  };
  return child;
}

const quiet = { log() {}, warn() {} };

test("capture: old Windows uses the default device without spawning the helper", async () => {
  let spawned = false;
  const capture = new ProcessLoopbackCapture({ binaryPath: "helper.exe", platform: "win32", release: "10.0.19045", spawnProcess: () => { spawned = true; }, log: quiet });
  assert.deepEqual(await capture.start({ bundleId: "windows:zoom", pids: [1] }), {
    mode: "default",
    reason: "os",
    message: "process loopback needs Windows build 20348 (this is 19045); using default device",
  });
  assert.equal(spawned, false);
});

test("capture: activation failure reported by the helper falls back", async () => {
  const child = fakeChild();
  let args;
  const capture = new ProcessLoopbackCapture({ binaryPath: "helper.exe", platform: "win32", release: "10.0.26100", spawnProcess: (_path, values) => { args = values; return child; }, log: quiet });
  const started = capture.start({ bundleId: "windows:zoom", pids: [42, 43] });
  assert.deepEqual(args, ["loopback-capture", "--pids", "42,43", "--rate", "48000"]);
  child.stderr.emit("data", Buffer.from('{"type":"failed","reason":"activation","message":"no client"}\n'));
  const result = await started;
  assert.equal(result.mode, "default");
  assert.equal(result.reason, "activation");
});

test("capture: frames flow, then silence while the app plays switches to the default device", async () => {
  const child = fakeChild();
  let clock = 0;
  const frames = [];
  const fallbacks = [];
  const logs = [];
  const capture = new ProcessLoopbackCapture({
    binaryPath: "helper.exe", platform: "win32", release: "10.0.26100", spawnProcess: () => child,
    onFrame: (samples) => frames.push(samples), onFallback: (result) => fallbacks.push(result),
    log: { log: (line) => logs.push(line), warn() {} }, now: () => clock,
  });
  const started = capture.start({ bundleId: "windows:ms-teams", pids: [5100] });
  child.stderr.emit("data", Buffer.from('{"type":"started","pids":[5100],"rate":48000}\n'));
  assert.deepEqual(await started, { mode: "process", sampleRate: 48000, pids: [5100] });

  child.stdout.emit("data", frame([0.3, -0.3]));
  assert.equal(frames.length, 1);
  clock = 1000;
  capture.updateApps([{ bundleId: "windows:ms-teams", peak: 0.4 }]);
  clock = 5000;
  child.stdout.emit("data", frame([0, 0]));
  assert.equal(fallbacks.length, 0);
  clock = 9000;
  child.stdout.emit("data", frame([0, 0]));
  assert.deepEqual(fallbacks, [{ fallback: true, reason: "silent", message: SILENT_MESSAGE }]);
  assert.ok(logs.includes(SILENT_MESSAGE));
  assert.equal(child.killed, true);
  child.stdout.emit("data", frame([0.5]));
  assert.equal(frames.length, 3, "no frames after the fallback");
});

test("capture: the helper dying mid-call falls back; stopping does not", async () => {
  const child = fakeChild();
  const fallbacks = [];
  const capture = new ProcessLoopbackCapture({ binaryPath: "helper.exe", platform: "win32", release: "10.0.26100", spawnProcess: () => child, onFallback: (result) => fallbacks.push(result), log: quiet });
  const started = capture.start({ bundleId: "windows:zoom", pids: [7] });
  child.stderr.emit("data", Buffer.from('{"type":"started","pids":[7],"rate":48000}\n'));
  await started;
  child.emit("close", 1);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].reason, "activation");

  const second = fakeChild();
  const stopped = [];
  const other = new ProcessLoopbackCapture({ binaryPath: "helper.exe", platform: "win32", release: "10.0.26100", spawnProcess: () => second, onFallback: (result) => stopped.push(result), log: quiet });
  const running = other.start({ bundleId: "windows:zoom", pids: [7] });
  second.stderr.emit("data", Buffer.from('{"type":"started","pids":[7],"rate":48000}\n'));
  await running;
  other.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stopped, []);
});
