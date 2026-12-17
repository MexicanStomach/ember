const test = require("node:test");
const assert = require("node:assert/strict");

const { cleanupTimeout, lightCleanup } = require("../src/dictation-cleanup");
const { convertNumbers } = require("../src/dictation-numbers");

test("numbers four and up, money, percentages and times are written in digits", () => {
  assert.equal(convertNumbers("five days a week"), "5 days a week");
  assert.equal(convertNumbers("a setup fee of three thousand dollars and a fifteen hundred dollar retainer"), "a setup fee of $3,000 and a $1,500 retainer");
  assert.equal(convertNumbers("one hundred percent"), "100%");
  assert.equal(convertNumbers("ninety nine percent of people"), "99% of people");
  assert.equal(convertNumbers("just a thousand bucks"), "just $1,000");
  assert.equal(convertNumbers("I have one hundred and fifty leads"), "I have 150 leads");
  assert.equal(convertNumbers("booked for Monday, eight fifteen AM"), "booked for Monday, 8:15 am");
  assert.equal(convertNumbers("call me at 3 PM."), "call me at 3 pm.");
  assert.equal(convertNumbers("meet at nine thirty"), "meet at 9:30");
  assert.equal(convertNumbers("back in twenty twenty six"), "back in 2026");
  assert.equal(convertNumbers("a three billion dollar market"), "a $3 billion market");
});

test("small numbers and idioms stay words", () => {
  assert.equal(convertNumbers("one of them and the two of us"), "one of them and the two of us");
  assert.equal(convertNumbers("a million ideas"), "a million ideas");
  assert.equal(convertNumbers("twenty-something people"), "twenty-something people");
  assert.equal(convertNumbers("I am free at 8 a.m."), "I am free at 8 a.m.");
});

test("numbers that aren't amounts or times are left alone", () => {
  assert.equal(convertNumbers("Which one am I supposed to call?"), "Which one am I supposed to call?");
  assert.equal(convertNumbers("Between ten and fifteen people came."), "Between 10 and 15 people came.");
  assert.equal(convertNumbers("He is five ten."), "He is five ten.");
  assert.equal(convertNumbers("two thousand eight"), "2008");
  assert.equal(convertNumbers("two thousand dollars"), "$2,000");
  assert.equal(convertNumbers("two point five percent"), "2.5%");
});

test("ordinary sentences that only look like fillers keep their words", () => {
  for (const sentence of [
    "My PIN is four four four four.",
    "She said no no no.",
    "I got an A I think.",
    "It is for a good cause we believe in.",
    "Cause and effect.",
    "However you want to do it.",
    "Also known as Bob.",
    "Like it or not, we ship.",
    "Everyone but John came.",
    "I cannot help but laugh.",
    "What is a question mark called?",
    "The new line feature is out.",
  ]) {
    assert.equal(lightCleanup(sentence), sentence);
  }
  assert.equal(lightCleanup("I left early, cause I was tired."), "I left early, because I was tired.");
});

test("opening So, Like and verbal habits are dropped", () => {
  assert.equal(lightCleanup("So we need to ship it. And so the plan is simple."), "We need to ship it. The plan is simple.");
  assert.equal(lightCleanup("Like we talked about, it works."), "We talked about, it works.");
  assert.equal(lightCleanup("Like I said, it works."), "Like I said, it works.");
  assert.equal(lightCleanup("It was, you know, a long day."), "It was, a long day.");
  assert.equal(lightCleanup("I mean, it was fine."), "It was fine.");
  assert.equal(lightCleanup("So many people came."), "So many people came.");
});

test("a short sentence and a but-clause join, and but takes a comma", () => {
  assert.equal(lightCleanup("It works. But it is slow."), "It works, but it is slow.");
  assert.equal(lightCleanup("It works but it is slow."), "It works, but it is slow.");
  assert.equal(lightCleanup("Nothing but good news, and not only this but also that."), "Nothing but good news, and not only this but also that.");
});

test("informal words, opening commas, spelled letters and repeats", () => {
  assert.equal(lightCleanup("I'm gonna call. Gotta run 'cause it's late."), "I'm going to call. Got to run because it's late.");
  assert.equal(lightCleanup("Also we need a plan. Okay let's go. Well done."), "Also, we need a plan. Okay, let's go. Well done.");
  assert.equal(lightCleanup("we are on M S T time"), "We are on MST time");
  assert.equal(lightCleanup("here's the the the the doc, do it do it now"), "Here's the doc, do it now");
  assert.equal(lightCleanup("set up the Q<unk>A agents"), "Set up the Q&A agents");
});

test("spoken punctuation and line breaks", () => {
  assert.equal(lightCleanup("are you coming question mark"), "Are you coming?");
  assert.equal(lightCleanup("first point new paragraph second point"), "First point\n\nSecond point");
  assert.equal(lightCleanup("first point. New paragraph. Second point"), "First point.\n\nSecond point");
});

test("code editors only get the safe fixes", () => {
  assert.equal(lightCleanup("so um run npm install five times", { capitalize: false }), "so run npm install five times");
});

test("rules can be skipped one at a time, for measuring them", () => {
  assert.equal(lightCleanup("So it works.", { skip: ["leading-so"] }), "So it works.");
});

test("the on-device model gets longer for longer dictations", () => {
  const words = (count) => Array(count).fill("word").join(" ");
  assert.equal(cleanupTimeout(words(10), {}), 4000);
  assert.equal(cleanupTimeout(words(10), { aiLocal: true }), 4000);
  assert.equal(cleanupTimeout(words(100), { aiLocal: true }), 7500);
  assert.equal(cleanupTimeout(words(1000), { aiLocal: true }), 12000);
});
