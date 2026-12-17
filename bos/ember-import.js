// The first time Bos Recorder starts, it brings over what you set up in Ember: the shortcut,
// dictionary, snippets, style rules and cleanup choice, plus your dictation history. API keys stay
// behind: each app encrypts its own with Windows, so Ember's can't be read here.

const fs = require("node:fs/promises");
const path = require("node:path");

const CARRIED = [
  "speakerName",
  "aiProvider",
  "localAiModelId",
  "openRouterModel",
  "transcriptionModelId",
  "microphoneId",
  "microphoneLabel",
  "dictationEnabled",
  "dictationHotkey",
  "dictationMode",
  "dictationWhisper",
  "dictationCleanup",
  "dictationHistory",
  "dictationKeepOnClipboard",
  "dictionary",
  "dictationSnippets",
  "dictationStyleRules",
  "dictationStylePresets",
  "commandModeEnabled",
  "commandHotkey",
];

/** Returns true when something was brought over. Does nothing once Bos has settings of its own. */
async function importEmberSettings({ settingsStore, emberSettingsPath, readFile = fs.readFile, copyFile = fs.copyFile, access = fs.access }) {
  if (Object.keys(settingsStore.data || {}).length) return false;
  let ember;
  try {
    ember = JSON.parse(await readFile(emberSettingsPath, "utf8"));
  } catch {
    return false;
  }
  const update = {};
  for (const key of CARRIED) if (ember[key] !== undefined) update[key] = ember[key];
  update.importedFromEmber = true;
  await settingsStore.save(update);
  // Ember's history file is the same format; copy it unless Bos already has one.
  const from = path.join(path.dirname(emberSettingsPath), "dictation-history.json");
  const to = path.join(path.dirname(settingsStore.filePath), "dictation-history.json");
  try {
    await access(to);
  } catch {
    await copyFile(from, to).catch(() => {});
  }
  return true;
}

module.exports = { CARRIED, importEmberSettings };
