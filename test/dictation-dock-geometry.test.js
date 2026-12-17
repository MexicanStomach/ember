const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// The geometry helpers don't touch Electron; stub it so the module loads under plain Node.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return { BrowserWindow: class {}, ipcMain: { on() {} }, screen: { on() {} } };
  return load.call(this, request, ...rest);
};
const { dockBounds, nearestEdge, normalizeEdge } = require("../src/dictation-dock");
Module._load = load;

const workArea = { x: 0, y: 0, width: 1920, height: 1040 };

test("the dock sits flush against the chosen edge, centered along it", () => {
  assert.deepEqual(dockBounds("right", workArea), { x: 1690, y: 432, width: 230, height: 176 });
  assert.deepEqual(dockBounds("left", workArea), { x: 0, y: 432, width: 230, height: 176 });
  assert.deepEqual(dockBounds("bottom", workArea), { x: 810, y: 920, width: 300, height: 120 });
});

test("a second display's offset is respected", () => {
  const second = { x: -1280, y: 100, width: 1280, height: 984 };
  assert.deepEqual(dockBounds("left", second), { x: -1280, y: 504, width: 230, height: 176 });
});

test("a drop snaps to the closest of left, right and bottom", () => {
  assert.equal(nearestEdge({ x: 40, y: 500 }, workArea), "left");
  assert.equal(nearestEdge({ x: 1900, y: 100 }, workArea), "right");
  assert.equal(nearestEdge({ x: 960, y: 1000 }, workArea), "bottom");
});

test("an unknown saved edge falls back to the right", () => {
  assert.equal(normalizeEdge("top"), "right");
  assert.equal(normalizeEdge(undefined), "right");
});
