// Brings your words and snippets over from Wispr Flow, read straight from its local database. Nothing
// is changed there, and nothing leaves this computer.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function wisprDatabasePath({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32") return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "Wispr Flow", "flow.sqlite");
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "Wispr Flow", "flow.sqlite");
  return null;
}

// Everyday words that a dictionary entry would wrongly capitalise everywhere ("Ace", "May").
const COMMON = new Set(
  "ace art bill bob dec jan mar may june july aug sept oct nov will mark sue max jack rose grace hope faith joy dawn rich ray pat sky summer august frank gene guy heather iris lily ruby amber penny"
    .split(" "),
);

/**
 * Wispr's dictionary rows as Ember dictionary entries and snippets. Wispr's built-in examples, deleted
 * rows, all-lowercase spelling hints (Ember would force them lowercase) and everyday words are left out.
 */
function wisprVocabulary(rows) {
  const dictionary = [];
  const snippets = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.isDeleted || row.source === "default") continue;
    const phrase = String(row.phrase || "").trim();
    const replacement = String(row.replacement || "").trim();
    if (!phrase) continue;
    if (row.isSnippet) {
      if (replacement) snippets.push({ trigger: phrase, text: replacement });
      continue;
    }
    if (replacement) {
      dictionary.push({ term: replacement, heardAs: [phrase] });
      continue;
    }
    if (/^[\p{Ll}\s]+$/u.test(phrase) || /["“”]/.test(phrase) || COMMON.has(phrase.toLowerCase())) continue;
    dictionary.push({ term: phrase, heardAs: [] });
  }
  return { dictionary, snippets };
}

const WORD = /(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}]*(?:[.'][\p{L}\p{N}]+)*(?![\p{L}\p{N}])/gu;

/**
 * Names whose capitals the polished text kept fixing, like "github" → "GitHub": a word is learned when
 * it was corrected in at least `minCorrections` dictations and is written that one way at least 90% of
 * the time outside a sentence start.
 */
function learnedCasing(pairs, { minCorrections = 3 } = {}) {
  const corrections = new Map();
  const spellings = new Map();
  for (const { raw, formatted } of pairs) {
    if (!raw || !formatted) continue;
    const rawForms = new Set(String(raw).match(WORD) || []);
    const seen = new Set();
    for (const match of String(formatted).matchAll(WORD)) {
      const word = match[0];
      const before = String(formatted).slice(0, match.index).trimEnd();
      if (!before || /[.!?:"“\n]$/.test(before)) continue; // a capital there is only the sentence start
      const key = word.toLowerCase();
      const counts = spellings.get(key) || new Map();
      counts.set(word, (counts.get(word) || 0) + 1);
      spellings.set(key, counts);
      if (seen.has(key) || word === key || rawForms.has(word)) continue;
      if (![...rawForms].some((form) => form.toLowerCase() === key)) continue;
      seen.add(key);
      corrections.set(word, (corrections.get(word) || 0) + 1);
    }
  }
  const learned = [];
  for (const [word, count] of corrections) {
    // "I'm" is only the pronoun, and "Costco's" comes with "Costco".
    if (count < minCorrections || word.length < 3 || /['’"]/.test(word) || COMMON.has(word.toLowerCase())) continue;
    const counts = spellings.get(word.toLowerCase());
    const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
    if (counts.get(word) / total >= 0.9) learned.push(word);
  }
  return learned.sort((a, b) => corrections.get(b) - corrections.get(a)).slice(0, 100);
}

function openWisprDatabase(file, { DatabaseSync = require("node:sqlite").DatabaseSync } = {}) {
  return new DatabaseSync(file, { readOnly: true });
}

/** What Wispr Flow has that Ember doesn't yet, or null when Wispr Flow isn't on this computer. */
function readWispr({ file = wisprDatabasePath(), open = openWisprDatabase, exists = fs.existsSync } = {}) {
  if (!file || !exists(file)) return null;
  const db = open(file);
  try {
    const vocabulary = wisprVocabulary(db.prepare("SELECT phrase, replacement, isSnippet, isDeleted, source FROM Dictionary").all());
    const pairs = db
      .prepare("SELECT asrText AS raw, formattedText AS formatted FROM History WHERE asrText IS NOT NULL AND formattedText IS NOT NULL ORDER BY timestamp DESC LIMIT 20000")
      .all();
    const known = new Set(vocabulary.dictionary.map((entry) => entry.term.toLowerCase()));
    for (const word of learnedCasing(pairs)) {
      if (!known.has(word.toLowerCase())) vocabulary.dictionary.push({ term: word, heardAs: [] });
    }
    return vocabulary;
  } finally {
    db.close();
  }
}

/** Adds what's new to your own lists; anything you already have stays as you set it. */
function mergeWispr(current, incoming) {
  const terms = new Set((current.dictionary || []).map((entry) => entry.term.toLowerCase()));
  const triggers = new Set((current.dictationSnippets || []).map((snippet) => snippet.trigger.toLowerCase()));
  const dictionary = incoming.dictionary.filter((entry) => !terms.has(entry.term.toLowerCase()));
  const snippets = incoming.snippets.filter((snippet) => !triggers.has(snippet.trigger.toLowerCase()));
  return { dictionary, snippets };
}

module.exports = { learnedCasing, mergeWispr, readWispr, wisprDatabasePath, wisprVocabulary };
