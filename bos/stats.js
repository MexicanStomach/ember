// Home's numbers, worked out from dictation history: words, dictations, and how many days in a row
// you've dictated.

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function startOfDay(time) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * @param {{ at: number, words?: number, kind?: string }[]} entries
 * @param {{ now?: Date }} options
 */
function dictationStats(entries, { now = new Date() } = {}) {
  const today = startOfDay(now.getTime());
  const weekStart = today - 6 * DAY_MS;
  const days = new Set();
  let totalWords = 0;
  let todayWords = 0;
  let weekWords = 0;
  let dictations = 0;
  for (const entry of entries) {
    const words = Number(entry.words) || 0;
    totalWords += words;
    if (entry.kind !== "edit") dictations += 1;
    if (entry.at >= today) todayWords += words;
    if (entry.at >= weekStart) weekWords += words;
    days.add(dayKey(entry.at));
  }
  // A streak still counts when today hasn't had a dictation yet but yesterday did.
  let streak = 0;
  let cursor = days.has(dayKey(today)) ? today : today - DAY_MS;
  while (days.has(dayKey(cursor))) {
    streak += 1;
    cursor = startOfDay(cursor - DAY_MS / 2);
  }
  return { totalWords, todayWords, weekWords, dictations, streak };
}

module.exports = { dictationStats };
