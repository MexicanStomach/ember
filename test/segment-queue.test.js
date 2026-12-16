const test = require("node:test");
const assert = require("node:assert/strict");
const { SegmentQueue } = require("../src/segment-queue");

test("segments run one at a time, in order", async () => {
  const queue = new SegmentQueue();
  const order = [];
  const results = await Promise.all([1, 2, 3].map((value) => queue.push(async () => {
    order.push(`start ${value}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(`end ${value}`);
  })));
  assert.deepEqual(results, [true, true, true]);
  assert.deepEqual(order, ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
});

test("while the model loads the queue holds at most 120 segments, dropping the oldest", async () => {
  let release;
  const loading = new Promise((resolve) => (release = resolve));
  const dropped = [];
  const ran = [];
  const queue = new SegmentQueue({ cap: 120, onDrop: (count) => dropped.push(count) });
  queue.push(() => loading);
  const pushes = [];
  for (let index = 0; index < 200; index += 1) pushes.push(queue.push(async () => ran.push(index)));
  assert.equal(queue.length, 120);
  assert.equal(dropped.length, 80);
  release();
  const results = await Promise.all(pushes);
  assert.equal(results.filter((result) => result === false).length, 80, "dropped segments resolve false");
  assert.deepEqual(ran, Array.from({ length: 120 }, (_, index) => index + 80), "the newest 120 survive");
  assert.equal(queue.length, 0);
});

test("a failing segment doesn't stop the ones after it", async () => {
  const queue = new SegmentQueue();
  const first = queue.push(async () => {
    throw new Error("boom");
  });
  const second = queue.push(async () => "ok");
  await assert.rejects(first, /boom/);
  assert.equal(await second, true);
  await queue.idle();
});
