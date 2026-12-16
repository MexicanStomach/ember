const test = require("node:test");
const assert = require("node:assert/strict");
const { ZoomAutoRecordingController } = require("../src/zoom-auto-recording");

function harness({ modelReady = false } = {}) {
  const timers = [];
  const state = { phase: "idle", origin: null, modelReady, starts: 0, missing: [] };
  const controller = new ZoomAutoRecordingController({
    getEnabled: () => true,
    getPhase: () => state.phase,
    getRecordingOrigin: () => state.origin,
    isModelReady: () => state.modelReady,
    onModelMissing: (source) => state.missing.push(source),
    onStart: async () => {
      state.starts += 1;
      state.phase = "recording";
      state.origin = "zoom-auto";
      return true;
    },
    onStop: async () => {
      state.phase = "idle";
      state.origin = null;
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timer.cleared = true;
    },
  });
  const pending = () => timers.filter((timer) => !timer.cleared && !timer.ran);
  const runNext = async () => {
    const timer = pending()[0];
    timer.ran = true;
    await timer.fn();
  };
  return { controller, state, pending, runNext };
}

const meet = { bundleId: "windows:chrome", app: "Google Meet", live: true, active: true, browser: true };

test("a call with no speech model notifies once and keeps auto-record on", async () => {
  const { controller, state, pending, runNext } = harness();
  controller.updateCallState(meet);
  await runNext();
  assert.equal(state.starts, 0, "nothing starts without a model");
  assert.deepEqual(state.missing, ["Google Meet"]);
  assert.equal(controller.snapshot().enabled, true);
  assert.equal(controller.snapshot().suppressed, false, "auto-record isn't switched off");
  assert.equal(controller.snapshot().waitingForModel, true);

  controller.updateCallState({ ...meet });
  controller.settingsChanged();
  assert.equal(pending().length, 0, "no retry loop while still missing");
  assert.equal(state.missing.length, 1, "the notification isn't repeated for the same call");

  // The call ends, and the next one is handled again.
  controller.updateCallState(null);
  assert.equal(controller.snapshot().waitingForModel, false);
  controller.updateCallState(meet);
  await runNext();
  assert.equal(state.missing.length, 2);
  assert.equal(state.starts, 0);
});

test("installing a model during the call starts the recording", async () => {
  const { controller, state, pending, runNext } = harness();
  controller.updateCallState(meet);
  await runNext();
  assert.equal(state.missing.length, 1);
  state.modelReady = true;
  controller.settingsChanged();
  assert.equal(pending().length, 1);
  await runNext();
  assert.equal(state.starts, 1);
  assert.equal(controller.snapshot().waitingForModel, false);
});

test("with a model installed nothing changes", async () => {
  const { controller, state, runNext } = harness({ modelReady: true });
  controller.updateCallState(meet);
  await runNext();
  assert.equal(state.starts, 1);
  assert.deepEqual(state.missing, []);
});
