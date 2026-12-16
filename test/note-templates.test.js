const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { TEMPLATES, allTemplates, templateById, templateFor, templatePrompt, normalizeCustomTemplates } = require("../src/note-templates");
const { SettingsStore } = require("../src/settings-store");
const { normalizeAnalysis } = require("../src/summary");
const { formatMeetingNote } = require("../src/note");
const { parseNote } = require("../src/library");

test("the template follows the call's choice, then the setting, then the calendar title", () => {
  assert.equal(templateFor({ title: "Acme demo" }).id, "sales");
  assert.equal(templateFor({ title: "Weekly 1:1 with Priya" }).id, "one-on-one");
  assert.equal(templateFor({ title: "Daily standup" }).id, "standup");
  assert.equal(templateFor({ title: "Candidate interview: Sam" }).id, "interview");
  assert.equal(templateFor({ title: "Lunch" }).id, "general");
  assert.equal(templateFor({ setting: "interview", title: "Acme demo" }).id, "interview");
  assert.equal(templateFor({ chosen: "standup", setting: "interview", title: "Acme demo" }).id, "standup");
  assert.match(templatePrompt(templateFor({ title: "Acme demo" })), /"Objections"/);
  assert.equal(templatePrompt(templateFor({ title: "Lunch" })), "");
});

test("template sections go from the model's JSON into the note and back", () => {
  const analysis = normalizeAnalysis(
    JSON.stringify({
      title: "Acme renewal",
      summary: ["One."],
      decisions: [],
      actionItems: [],
      sections: [
        { heading: "Objections", items: ["Price feels high next to Otter", "Timing this quarter"] },
        { heading: "## Next steps", items: ["Send the comparison by Wednesday"] },
        { heading: "Budget and timeline", items: [] },
      ],
    }),
  );
  assert.deepEqual(analysis.sections.map((section) => section.heading), ["Objections", "Next steps", "Budget and timeline"]);
  const markdown = formatMeetingNote({
    startedAt: new Date(2026, 9, 5, 11),
    endedAt: new Date(2026, 9, 5, 11, 30),
    transcript: "Dana Lee: It's expensive.",
    audioFileName: "x.webm",
    analysis: { ...analysis, template: "Sales call", transcriptionProvider: "Phonon-2", summaryProvider: "OpenRouter" },
  });
  assert.match(markdown, /- \*\*Template:\*\* Sales call/);
  assert.match(markdown, /## Objections\n\n- Price feels high next to Otter/);
  const note = parseNote(markdown);
  assert.equal(note.template, "Sales call");
  assert.deepEqual(note.sections, [
    { heading: "Objections", items: ["Price feels high next to Otter", "Timing this quarter"] },
    { heading: "Next steps", items: ["Send the comparison by Wednesday"] },
    { heading: "Budget and timeline", items: [] },
  ]);
  assert.equal(note.summary[0], "One.");
});

const CUSTOM = {
  "custom-board": {
    id: "custom-board",
    name: "Board review",
    instructions: "Focus on the numbers and what the board asked for.",
    sections: ["Metrics", "Asks"],
    updatedAt: 5,
  },
  "custom-old": { id: "custom-old", name: "Old", instructions: "", sections: [], updatedAt: 3, deleted: true },
};

test("custom templates follow the built-ins, without deleted ones", () => {
  const list = allTemplates(CUSTOM);
  assert.deepEqual(list.slice(0, TEMPLATES.length).map((template) => template.id), TEMPLATES.map((template) => template.id));
  assert.deepEqual(list.slice(TEMPLATES.length).map((template) => [template.id, template.label, template.custom]), [["custom-board", "Board review", true]]);
});

test("a custom template is selectable, a deleted or unknown one falls back to General", () => {
  assert.equal(templateById("custom-board", CUSTOM).label, "Board review");
  assert.equal(templateFor({ chosen: "custom-board", custom: CUSTOM }).id, "custom-board");
  assert.equal(templateFor({ setting: "custom-board", title: "Acme demo", custom: CUSTOM }).id, "custom-board");
  assert.equal(templateById("custom-old", CUSTOM).id, "general");
  assert.equal(templateById("custom-nope", CUSTOM).id, "general");
  assert.equal(templateById("sales").id, "sales");
});

test("a custom template's prompt has its sections and instructions, like the built-ins", () => {
  const prompt = templatePrompt(templateById("custom-board", CUSTOM));
  assert.match(prompt, /This is a board review call\./);
  assert.match(prompt, /"Metrics", "Asks"/);
  assert.match(prompt, /Focus on the numbers and what the board asked for\./);
  const instructionsOnly = { "custom-x": { id: "custom-x", name: "Coaching", instructions: "Note every question asked.", sections: [], updatedAt: 1 } };
  assert.match(templatePrompt(templateById("custom-x", instructionsOnly)), /Note every question asked\./);
});

test("custom templates are cleaned up: bad ids dropped, names and sections trimmed", () => {
  const clean = normalizeCustomTemplates({
    "custom-ok": { id: "custom-ok", name: "  Retro  ", instructions: "x".repeat(3000), sections: [" Went well ", "", "Went well", "To change"], updatedAt: 2 },
    "../evil": { id: "../evil", name: "Bad", sections: [], updatedAt: 1 },
    "custom-noname": { id: "custom-noname", name: " ", sections: [], updatedAt: 1 },
  });
  assert.deepEqual(Object.keys(clean), ["custom-ok"]);
  assert.equal(clean["custom-ok"].name, "Retro");
  assert.equal(clean["custom-ok"].instructions.length, 1000);
  assert.deepEqual(clean["custom-ok"].sections, ["Went well", "To change"]);
});

test("saving custom templates stamps changes and turns removals into tombstones", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "templates-"));
  try {
    const store = await new SettingsStore({ filePath: path.join(dir, "settings.json"), safeStorage: { isEncryptionAvailable: () => false } }).load();
    const board = { id: "custom-board", name: "Board review", instructions: "Numbers.", sections: ["Metrics"] };
    await store.save({ customTemplates: { "custom-board": board }, noteTemplate: "custom-board" });
    const first = store.runtime().customTemplates["custom-board"];
    assert.ok(first.updatedAt > 0);
    assert.equal(store.runtime().noteTemplate, "custom-board");
    await store.save({ customTemplates: { "custom-board": board } });
    assert.equal(store.runtime().customTemplates["custom-board"].updatedAt, first.updatedAt);
    await store.save({ customTemplates: {} });
    assert.equal(store.runtime().customTemplates["custom-board"].deleted, true);
    assert.equal(store.publicState().customTemplates["custom-board"].deleted, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
