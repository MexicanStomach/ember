const test = require("node:test");
const assert = require("node:assert/strict");
const { dictationStats } = require("../bos/stats");
const { importEmberSettings } = require("../bos/ember-import");

const at = (daysAgo, hour = 10) => {
  const date = new Date(2026, 11, 17, hour);
  date.setDate(date.getDate() - daysAgo);
  return date.getTime();
};
const now = new Date(2026, 11, 17, 15);

test("stats count words, dictations and the streak of days in a row", () => {
  const entries = [
    { at: at(0), words: 12, kind: "dictation" },
    { at: at(0, 8), words: 5, kind: "edit" },
    { at: at(1), words: 20, kind: "dictation" },
    { at: at(2), words: 8, kind: "dictation" },
    { at: at(4), words: 100, kind: "dictation" },
    { at: at(10), words: 50, kind: "dictation" },
  ];
  assert.deepEqual(dictationStats(entries, { now }), { totalWords: 195, todayWords: 17, weekWords: 145, dictations: 5, streak: 3 });
});

test("a streak survives a morning with no dictation yet, and is zero after a missed day", () => {
  assert.equal(dictationStats([{ at: at(1), words: 1 }, { at: at(2), words: 1 }], { now }).streak, 2);
  assert.equal(dictationStats([{ at: at(2), words: 1 }], { now }).streak, 0);
  assert.equal(dictationStats([], { now }).streak, 0);
});

test("first run brings Ember's dictation setup over, but never its key, and only once", async () => {
  const saved = [];
  const store = { data: {}, filePath: "C:/bos/settings.json", save: async (update) => saved.push(update) };
  const copies = [];
  const ember = { dictationHotkey: { keyCode: 1, modifiers: [] }, dictionary: [{ term: "Kubernetes", heardAs: [] }], openRouterKey: "secret", notesDir: "D:/notes" };
  const done = await importEmberSettings({
    settingsStore: store,
    emberSettingsPath: "C:/ember/settings.json",
    readFile: async () => JSON.stringify(ember),
    access: async () => {
      throw new Error("missing");
    },
    copyFile: async (from, to) => copies.push([from, to]),
  });
  assert.equal(done, true);
  assert.deepEqual(saved[0].dictionary, ember.dictionary);
  assert.equal(saved[0].openRouterKey, undefined);
  assert.equal(saved[0].notesDir, undefined);
  assert.equal(copies.length, 1);
  assert.match(copies[0][1].replace(/\\/g, "/"), /C:\/bos\/dictation-history\.json$/);

  const again = await importEmberSettings({ settingsStore: { ...store, data: { dictationEnabled: true } }, emberSettingsPath: "x", readFile: async () => "{}" });
  assert.equal(again, false);
});
