#!/usr/bin/env node
// Measures the on-device dictation cleanup against text you consider right.
//
//   node scripts/eval-dictation-cleanup.js pairs.jsonl [--raw asrText] [--target formattedText] [--asr ember-asr.json]
//
// pairs.jsonl has one JSON object per line holding the raw transcript and the text it should become.
// With --asr, the raw text comes from that file instead ({ id: text }, matched on --id, default
// transcriptEntityId), to score a different recognizer's output against the same targets.
// It prints the share of words and punctuation that differ from the target, before and after the
// cleanup, and what each rule adds on its own. Your dictations never leave this machine.

const fs = require("node:fs");
const { RULES, lightCleanup } = require("../src/dictation-cleanup");

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
}

const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}'’$%:,.-]*[\p{L}\p{N}%]|[\p{L}\p{N}]|[^\s\p{L}\p{N}]/gu;
const tokens = (text) => String(text || "").trim().match(TOKEN) || [];

function distance(a, b) {
  let previous = new Int32Array(b.length + 1).map((_, index) => index);
  let current = new Int32Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: eval-dictation-cleanup.js pairs.jsonl [--raw field] [--target field] [--asr file.json]");
    process.exit(1);
  }
  const rawField = option("raw", "asrText");
  const targetField = option("target", "formattedText");
  const idField = option("id", "transcriptEntityId");
  const asr = option("asr") ? JSON.parse(fs.readFileSync(option("asr"), "utf8")) : null;
  const limit = Number(option("limit", 0));

  let pairs = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((row) => ({ raw: asr ? asr[row[idField]] : row[rawField], target: row[targetField] }))
    .filter((pair) => typeof pair.raw === "string" && pair.raw.trim() && typeof pair.target === "string" && pair.target.trim())
    .map((pair) => ({ ...pair, targetTokens: tokens(pair.target) }))
    .filter((pair) => pair.targetTokens.length <= 400);
  if (limit) pairs = pairs.slice(-limit);

  const score = (transform) => {
    let errors = 0;
    let total = 0;
    const each = [];
    for (const pair of pairs) {
      const error = distance(tokens(transform(pair.raw)), pair.targetTokens);
      errors += error;
      total += pair.targetTokens.length;
      each.push(error);
    }
    return { rate: errors / total, each };
  };

  const raw = score((text) => text);
  const all = score((text) => lightCleanup(text));
  const percent = (value) => `${(value * 100).toFixed(2)}%`;
  console.log(`${pairs.length} dictations`);
  console.log(`differs from target: raw ${percent(raw.rate)}, after cleanup ${percent(all.rate)}`);
  console.log("\nrule                  alone helps / hurts   rate without it");
  for (const rule of RULES) {
    const without = score((text) => lightCleanup(text, { skip: [rule.name] }));
    let helps = 0;
    let hurts = 0;
    without.each.forEach((error, index) => {
      if (all.each[index] < error) helps += 1;
      else if (all.each[index] > error) hurts += 1;
    });
    console.log(`${rule.name.padEnd(22)}${String(helps).padStart(6)} / ${String(hurts).padEnd(8)}${percent(without.rate)}`);
  }
}

main();
