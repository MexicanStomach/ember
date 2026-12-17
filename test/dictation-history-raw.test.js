const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { DictationHistory } = require("../src/dictation-history");

test("history keeps what was heard when the cleanup changed it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ember-history-"));
  const history = new DictationHistory(path.join(dir, "history.json"));
  const changed = await history.add({ text: "We need 5 people.", raw: "so we need five people" });
  const same = await history.add({ text: "Hello there.", raw: "Hello there." });
  assert.equal(changed.raw, "so we need five people");
  assert.equal(same.raw, undefined);
  const { entries: [latest] } = await history.list();
  assert.equal(latest.text, "Hello there.");
});
