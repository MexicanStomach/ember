const test = require("node:test");
const assert = require("node:assert/strict");
const { dedupeOverlap } = require("../src/transcript-dedupe");

test("drops the words the 0.3 s overlap repeated from the previous segment", () => {
  assert.equal(dedupeOverlap("we should ship it on Friday", "on Friday, then tell the team"), "then tell the team");
  assert.equal(dedupeOverlap("and the next step is", "Step is. Writing the plan"), "Writing the plan");
  assert.equal(dedupeOverlap("so let's go", "go"), "");
});

test("matches at most the previous segment's last four words, case and punctuation aside", () => {
  assert.equal(dedupeOverlap("one two three four five", "Two, three four five six"), "six");
  // A five-word repeat is longer than any overlap, so it is speech, not the overlap.
  assert.equal(dedupeOverlap("one two three four five", "one two three four five six"), "one two three four five six");
  assert.equal(dedupeOverlap("one two three four five", "three four five six"), "six");
  assert.equal(dedupeOverlap("It's DONE.", "it's done right"), "right");
});

test("leaves the new segment alone when it doesn't start with the previous one's ending", () => {
  assert.equal(dedupeOverlap("we should ship it", "next week"), "next week");
  assert.equal(dedupeOverlap("", "hello there"), "hello there");
  assert.equal(dedupeOverlap("hello there", ""), "");
  assert.equal(dedupeOverlap("we ship it", "shipping it"), "shipping it");
});
