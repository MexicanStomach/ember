// Spoken numbers to digits, the way people write them in messages: "five days" → "5 days",
// "fifteen hundred dollars" → "$1,500", "ninety five percent" → "95%", "eight fifteen PM" → "8:15 pm".
// One, two and three stay words on their own ("one of them", "the two of us"); money, percentages
// and times always use digits.

const UNITS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES = { hundred: 100, thousand: 1000 };
const BIG = "million|billion|trillion";

const NUMBER_WORD = `(?:${[...Object.keys(UNITS), ...Object.keys(TENS)].join("|")})(?:-(?:${Object.keys(UNITS).slice(1, 10).join("|")}))?`;
const RUN_WORD = `(?:${NUMBER_WORD}|hundred|thousand)`;
// A run of number words, with "and" allowed after a scale ("one hundred and fifty").
const RUN = new RegExp(`(?<![\\p{L}\\p{N}'-])(?:(a)\\s+(?=(?:hundred|thousand)\\b))?(${RUN_WORD}(?:(?:(?<=hundred|thousand)\\s+and\\s+|\\s+)${RUN_WORD})*)(?![\\p{L}\\p{N}'-])`, "giu");

function wordValue(word) {
  const lower = word.toLowerCase();
  if (lower in UNITS) return UNITS[lower];
  if (lower in TENS) return TENS[lower];
  const [tens, unit] = lower.split("-");
  if (tens in TENS && unit in UNITS) return TENS[tens] + UNITS[unit];
  return null;
}

/** Splits a run of number words into the separate numbers it holds ("twenty five thirty" → 25, 30). */
function parseRun(text) {
  const words = text.split(/\s+/).filter((word) => word.toLowerCase() !== "and");
  const numbers = [];
  let total = 0;
  let current = null; // the group below the last scale
  let lastKind = null; // "unit", "tens", "scale"
  let wordCount = 0;
  const flush = () => {
    if (current === null && !total) return;
    numbers.push({ value: total + (current || 0), words: wordCount });
    total = 0;
    current = null;
    lastKind = null;
    wordCount = 0;
  };
  for (const word of words) {
    const lower = word.toLowerCase();
    if (lower in SCALES) {
      const scale = SCALES[lower];
      if (current === null) current = 1;
      if (scale === 100) {
        if (current >= 100) { flush(); current = 1; }
        current *= 100;
      } else {
        total = (total + current) * scale;
        current = null;
      }
      lastKind = "scale";
      wordCount += 1;
      continue;
    }
    const value = wordValue(word);
    if (value === null) continue;
    const isTens = lower in TENS;
    const fits =
      lastKind === null ||
      (lastKind === "scale" && (current === null || current % 100 === 0) && value < 100) ||
      (lastKind === "tens" && value < 10 && current % 10 === 0);
    if (!fits) flush();
    current = (current || 0) + value;
    lastKind = value < 10 ? "unit" : isTens ? "tens" : "teen";
    wordCount += 1;
  }
  flush();
  return numbers;
}

function format(value) {
  return value.toLocaleString("en-US");
}

/** "twenty twenty six" and "nineteen ninety" are years; their halves are written together. */
function joinYears(numbers) {
  const result = [];
  for (let index = 0; index < numbers.length; index += 1) {
    const first = numbers[index];
    const next = numbers[index + 1];
    if (next && (first.value === 19 || first.value === 20) && next.value >= 10 && next.value < 100) {
      result.push({ value: first.value * 100 + next.value, words: first.words + next.words, year: true });
      index += 1;
    } else {
      result.push(first);
    }
  }
  return result;
}

// "AM" and "PM" as recognized, not "am" the verb ("which one am I"). A written "a.m." is left as
// the speaker's choice.
const MERIDIEM = String.raw`(?:AM|PM|am|pm)(?![\p{L}])(?!\s+(?:I|we|you|they|he|she|it)\b)`;
const SPOKEN_MERIDIEM = String.raw`(?:AM|PM)(?![\p{L}])(?!\s+(?:I|we|you|they|he|she|it)\b)`;

function meridiem(text) {
  return /^p/i.test(text) ? "pm" : "am";
}

/** "eight fifteen PM" → "8:15 pm", "three PM" → "3 pm", "8:15 AM" → "8:15 am". */
function convertTimes(text) {
  const spoken = new RegExp(`(?<![\\p{L}\\p{N}])(${NUMBER_WORD}(?:\\s+(?:oh\\s+)?${NUMBER_WORD}){0,2})\\s+(${SPOKEN_MERIDIEM})`, "gu");
  let result = text.replace(spoken, (match, clock, mark) => {
    const parts = clock.split(/\s+/);
    const hour = wordValue(parts[0]);
    if (hour === null || hour < 1 || hour > 12) return match;
    const rest = parts.slice(1).filter((word) => word.toLowerCase() !== "oh");
    let minutes = 0;
    if (rest.length) {
      const parsed = parseRun(rest.join(" "));
      if (parsed.length !== 1 || parsed[0].value > 59) return match;
      minutes = parsed[0].value;
    }
    const clockText = rest.length ? `${hour}:${String(minutes).padStart(2, "0")}` : String(hour);
    return `${clockText} ${meridiem(mark)}`;
  });
  // Times already in digits only need the am/pm written the same way.
  result = result.replace(new RegExp(`(?<![\\p{L}])(\\d{1,2}(?::\\d{2})?)\\s*(${MERIDIEM})`, "gu"), (_m, clock, mark) => `${clock} ${meridiem(mark)}`);
  return result;
}

const DIGIT = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const DECIMAL = new RegExp(`(?<![\\p{L}\\p{N}'-])(${RUN_WORD}(?:\\s+${RUN_WORD})*)\\s+point\\s+(${DIGIT}(?:\\s+${DIGIT})*)(?![\\p{L}\\p{N}'-])`, "giu");
const DIGIT_VALUE = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };

/** "two point five" → "2.5". */
function convertDecimals(text) {
  return text.replace(DECIMAL, (match, whole, fraction) => {
    const numbers = parseRun(whole);
    if (numbers.length !== 1) return match;
    return `${numbers[0].value}.${fraction.split(/\s+/).map((word) => DIGIT_VALUE[word.toLowerCase()]).join("")}`;
  });
}

// "at nine thirty": two numbers read as a time only after a word that introduces one.
const BEFORE_TIME = /\b(?:at|by|around|from|until|till|before|after|about|since)\s+$/i;

function convertNumbers(text) {
  let result = convertDecimals(convertTimes(String(text || "")));
  result = result.replace(RUN, (match, article, run, offset, whole) => {
    const numbers = joinYears(parseRun(run));
    const after = whole.slice(offset + match.length);
    const unitFollows = new RegExp(`^\\s+(?:percent|dollars?|bucks|${BIG})\\b`, "i").test(after);
    const keepWords = numbers.length === 1 && numbers[0].words === 1 && numbers[0].value <= 3 && !unitFollows && !article;
    if (keepWords) return match;
    if (numbers.length === 1) {
      const [number] = numbers;
      // "two thousand eight" is a year; "two thousand dollars" is money.
      const spokenYear = /^two\s+thousand\s/i.test(run) && number.value > 2000 && number.value < 2100 && !unitFollows;
      return number.year || spokenYear ? String(number.value) : format(number.value);
    }
    // "nine thirty" is a time. Other runs of separate numbers ("one two three") are left as spoken.
    const [hour, minutes] = numbers;
    if (numbers.length === 2 && BEFORE_TIME.test(whole.slice(0, offset)) && hour.value >= 1 && hour.value <= 12 && hour.words === 1 && minutes.value >= 10 && minutes.value <= 59) {
      return `${hour.value}:${minutes.value}`;
    }
    return match;
  });
  // Money, percentages and big round numbers.
  result = result.replace(new RegExp(`(?<![\\p{L}$])(\\d[\\d,]*(?:\\.\\d+)?)(\\s+(?:${BIG}))?\\s+(?:dollars?|bucks)(?![\\p{L}])`, "giu"), (_m, amount, big = "") => `$${amount}${big}`);
  result = result.replace(/(\d)\s+percent(?![\p{L}])/giu, "$1%");
  return result;
}

module.exports = { convertNumbers, parseRun };
