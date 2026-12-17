const test = require("node:test");
const assert = require("node:assert/strict");

const { learnedCasing, readWispr, wisprDatabasePath, wisprVocabulary } = require("../src/wispr-import");

test("finds Wispr Flow's database on Windows and the Mac", () => {
  assert.equal(wisprDatabasePath({ platform: "win32", env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" } }), "C:\\Users\\a\\AppData\\Roaming\\Wispr Flow\\flow.sqlite");
  assert.equal(wisprDatabasePath({ platform: "darwin", home: "/Users/a" }), "/Users/a/Library/Application Support/Wispr Flow/flow.sqlite");
  assert.equal(wisprDatabasePath({ platform: "linux" }), null);
});

test("Wispr's words become dictionary entries and snippets, without its examples or risky words", () => {
  const { dictionary, snippets } = wisprVocabulary([
    { phrase: "Acme Corp", replacement: null, isSnippet: 0, isDeleted: 0, source: "manual" },
    { phrase: "btw", replacement: "by the way", isSnippet: 0, isDeleted: 0, source: "default" },
    { phrase: "my address", replacement: "1 Main St", isSnippet: 1, isDeleted: 0, source: "manual" },
    { phrase: "acmeco", replacement: "AcmeCo", isSnippet: 0, isDeleted: 0, source: "manual" },
    { phrase: "Gone", replacement: null, isSnippet: 0, isDeleted: 1, source: "manual" },
    { phrase: "intranet", replacement: null, isSnippet: 0, isDeleted: 0, source: "user_edits" },
    { phrase: "Ace", replacement: null, isSnippet: 0, isDeleted: 0, source: "user_edits" },
  ]);
  assert.deepEqual(dictionary, [{ term: "Acme Corp", heardAs: [] }, { term: "AcmeCo", heardAs: ["acmeco"] }]);
  assert.deepEqual(snippets, [{ trigger: "my address", text: "1 Main St" }]);
});

test("names the polished text kept capitalising are learned; sentence starts and pronouns aren't", () => {
  const pair = { raw: "i pushed it to github and i'm done. okay we use github", formatted: "I pushed it to GitHub and I'm done. Okay, we use GitHub" };
  const learned = learnedCasing([pair, pair, pair]);
  assert.deepEqual(learned, ["GitHub"]);
  assert.deepEqual(learnedCasing([pair, pair]), []);
});

test("several spellings of one word become one entry", () => {
  const { dictionary } = wisprVocabulary([
    { phrase: "Jon", replacement: "John", isSnippet: 0, isDeleted: 0, source: "manual" },
    { phrase: "Jhon", replacement: "John", isSnippet: 0, isDeleted: 0, source: "manual" },
    { phrase: "John", replacement: null, isSnippet: 0, isDeleted: 0, source: "manual" },
  ]);
  assert.deepEqual(dictionary, [{ term: "John", heardAs: ["Jon", "Jhon"] }]);
});

test("reads the database through the given opener", () => {
  const db = {
    prepare: (sql) => ({
      all: () =>
        sql.includes("FROM Dictionary")
          ? [{ phrase: "Acme Corp", replacement: null, isSnippet: 0, isDeleted: 0, source: "manual" }]
          : [],
    }),
    close: () => {},
  };
  const found = readWispr({ file: "flow.sqlite", exists: () => true, open: () => db });
  assert.deepEqual(found, { dictionary: [{ term: "Acme Corp", heardAs: [] }], snippets: [] });
  assert.equal(readWispr({ file: "missing", exists: () => false }), null);
});
