// Windows live segments overlap by 0.3 s so no word is cut, which means the next segment can
// start with the words the previous one ended on. Those are dropped from the next one.
const MAX_OVERLAP_WORDS = 4;

function normalizeWord(word) {
  return word.toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, "").replace(/^'+|'+$/g, "");
}

function dedupeOverlap(prevText, nextText) {
  const next = String(nextText || "").trim();
  if (!next) return "";
  const previous = String(prevText || "")
    .split(/\s+/)
    .map(normalizeWord)
    .filter(Boolean)
    .slice(-MAX_OVERLAP_WORDS);
  const tokens = next.split(/\s+/);
  const words = tokens.map(normalizeWord);
  for (let count = Math.min(previous.length, words.length); count > 0; count -= 1) {
    const tail = previous.slice(previous.length - count);
    if (tail.every((word, index) => word === words[index])) return tokens.slice(count).join(" ");
  }
  return next;
}

module.exports = { dedupeOverlap };
