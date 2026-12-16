const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { isInside } = require("../src/sync/paths");
const { effectiveNotesDir } = require("../src/sync/app-sync");

const win = { pathImpl: path.win32, platform: "win32" };

test("a folder inside a drive root counts as inside it", () => {
  assert.equal(isInside("G:\\Ember\\Meetings", "G:\\", win), true);
  assert.equal(isInside("G:\\My Drive\\Ember\\Meetings", "G:\\My Drive", win), true);
  assert.equal(isInside("g:\\my drive\\Ember", "G:\\My Drive\\", win), true);
});

test("the folder itself, siblings and other drives are not inside", () => {
  assert.equal(isInside("G:\\", "G:\\", win), false);
  assert.equal(isInside("G:\\My Drive", "G:\\My Drive", win), false);
  assert.equal(isInside("G:\\My Drive 2\\Ember", "G:\\My Drive", win), false);
  assert.equal(isInside("D:\\Ember", "G:\\", win), false);
  assert.equal(isInside("G:\\..notes", "G:\\", win), true);
});

test("posix paths compare case-sensitively except on macOS", () => {
  const posix = { pathImpl: path.posix };
  assert.equal(isInside("/Users/me/Drive/Ember", "/Users/me/Drive", { ...posix, platform: "linux" }), true);
  assert.equal(isInside("/users/me/drive/Ember", "/Users/me/Drive", { ...posix, platform: "linux" }), false);
  assert.equal(isInside("/users/me/drive/Ember", "/Users/me/Drive", { ...posix, platform: "darwin" }), true);
  assert.equal(isInside("/", "/", { ...posix, platform: "linux" }), false);
  assert.equal(isInside("/Ember", "/", { ...posix, platform: "linux" }), true);
});

test("notes fall back while a Drive-root sync folder is missing", { skip: process.platform !== "win32" }, () => {
  const sync = { enabled: true, root: "G:\\", previousNotesDir: "C:\\Users\\me\\Notes" };
  assert.equal(effectiveNotesDir({ notesDir: "G:\\Ember\\Meetings", sync }, () => false), sync.previousNotesDir);
  assert.equal(effectiveNotesDir({ notesDir: "G:\\Ember\\Meetings", sync }, () => true), "G:\\Ember\\Meetings");
});
