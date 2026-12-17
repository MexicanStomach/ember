const test = require("node:test");
const assert = require("node:assert/strict");

const { LiveBleedFilter, sameSpeech } = require("../src/live-bleed");

function fakeTimers() {
  const pending = new Set();
  return {
    setTimeout: (fn) => {
      const timer = { fn };
      pending.add(timer);
      return timer;
    },
    clearTimeout: (timer) => pending.delete(timer),
    runAll: () => {
      for (const timer of [...pending]) {
        pending.delete(timer);
        timer.fn();
      }
    },
  };
}

function setup() {
  const shown = [];
  const dropped = [];
  const timers = fakeTimers();
  const filter = new LiveBleedFilter({ emit: (s) => shown.push(s.text), drop: (s) => dropped.push(s.text), timers });
  return { filter, shown, dropped, timers };
}

const CALL = "Um you know something at full capacity, so a little bit off capacity, especially here.";
const HEARD = "Um yeah something that's full capacity so a little bit off capacity, especially here.";

test("the microphone's copy of the call is recognised despite small differences", () => {
  assert.equal(sameSpeech(HEARD, CALL), true);
  assert.equal(sameSpeech("Can you send me the deck tomorrow?", CALL), false);
  assert.equal(sameSpeech("Okay.", "Okay."), true);
  assert.equal(sameSpeech("Okay.", "Sure."), false);
});

test("a microphone line after the call's line from the same moment is dropped", () => {
  const { filter, shown, dropped } = setup();
  filter.addSystem({ text: CALL, startedAt: 31000, endedAt: 37000 });
  filter.addMicrophone({ text: HEARD, startedAt: 31100, endedAt: 37200 });
  assert.deepEqual(shown, [CALL]);
  assert.deepEqual(dropped, [HEARD]);
});

test("a microphone line waits for the call's audio from the same moment, then is dropped", () => {
  const { filter, shown, dropped } = setup();
  const done = filter.systemQueued({ startedAt: 31000, endedAt: 37000 });
  filter.addMicrophone({ text: HEARD, startedAt: 31100, endedAt: 37200 });
  assert.deepEqual(shown, []);
  filter.addSystem({ text: CALL, startedAt: 31000, endedAt: 37000 });
  done();
  assert.deepEqual(shown, [CALL]);
  assert.deepEqual(dropped, [HEARD]);
});

test("your own words while the other side talks are kept", () => {
  const { filter, shown } = setup();
  const done = filter.systemQueued({ startedAt: 31000, endedAt: 37000 });
  filter.addMicrophone({ text: "Can you send me the deck tomorrow?", startedAt: 32000, endedAt: 34000 });
  filter.addSystem({ text: CALL, startedAt: 31000, endedAt: 37000 });
  done();
  assert.deepEqual(shown, [CALL, "Can you send me the deck tomorrow?"]);
});

test("a microphone line with no call audio around it shows at once; held lines go out on flush or timeout", () => {
  const { filter, shown, timers } = setup();
  filter.addMicrophone({ text: "Hello everyone.", startedAt: 1000, endedAt: 2000 });
  assert.deepEqual(shown, ["Hello everyone."]);
  filter.systemQueued({ startedAt: 10000, endedAt: 15000 });
  filter.addMicrophone({ text: "Let me share my screen.", startedAt: 11000, endedAt: 13000 });
  assert.deepEqual(shown, ["Hello everyone."]);
  timers.runAll();
  assert.deepEqual(shown, ["Hello everyone.", "Let me share my screen."]);
});

test("the same words said minutes apart are both kept", () => {
  const { filter, shown } = setup();
  filter.addSystem({ text: CALL, startedAt: 31000, endedAt: 37000 });
  filter.addMicrophone({ text: HEARD, startedAt: 120000, endedAt: 126000 });
  assert.deepEqual(shown, [CALL, HEARD]);
});
