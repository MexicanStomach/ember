// Bos Recorder: dictation first. Press a shortcut (or the edge button), speak, and the words are typed
// into the app you're in. It shares Ember's speech engine, models and cleanup, but none of Ember's
// meeting machinery, so there is far less running in the background.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { app, BrowserWindow, Menu, Tray, clipboard, ipcMain, nativeImage, safeStorage, shell } = require("electron");

const PRODUCT = "Bos Recorder";
app.setName(PRODUCT);
// BOS_USER_DATA keeps test runs out of your real settings and history.
app.setPath("userData", process.env.BOS_USER_DATA || path.join(app.getPath("appData"), PRODUCT));
if (process.platform === "win32") app.setAppUserModelId("com.mexicanstomach.bosrecorder");
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const SRC = path.join(__dirname, "..", "src");
const { getSettings, loadEnvironment, modelCandidates } = require(path.join(SRC, "config"));
const { SettingsStore } = require(path.join(SRC, "settings-store"));
const { detectTranscriptionModels } = require(path.join(SRC, "transcription-models"));
const { TranscriberService } = require(path.join(SRC, "transcriber-service"));
const { LiveParakeetTranscriber } = require(path.join(SRC, "live-transcription"));
const { LivePhononTranscriber, encodeWav } = require(path.join(SRC, "phonon-transcription"));
const { transcribeLocally } = require(path.join(SRC, "transcription"));
const { DictationController, boostQuietSpeech, splitForTranscription } = require(path.join(SRC, "dictation"));
const { DictationOverlay } = require(path.join(SRC, "dictation-overlay"));
const { DictationDock } = require(path.join(SRC, "dictation-dock"));
const { CommandModeController, rewriteSelection } = require(path.join(SRC, "command-mode"));
const { cleanDictation } = require(path.join(SRC, "dictation-cleanup"));
const { vocabularyHint } = require(path.join(SRC, "dictionary"));
const { styleFor } = require(path.join(SRC, "dictation-style"));
const { HotkeyHelper, hotkeyHelperPath, hotkeyLabel, normalizeHotkey } = require(path.join(SRC, "hotkey"));
const { DictationHistory } = require(path.join(SRC, "dictation-history"));
const { DictionarySuggestions } = require(path.join(SRC, "dictionary-suggestions"));
const wisprImport = require(path.join(SRC, "wispr-import"));
const { AI_MODELS_DIR, ModelManager, aiCatalogForPlatform, catalogForPlatform, catalogTargetPath } = require(path.join(SRC, "model-manager"));
const { LocalAI } = require(path.join(SRC, "local-ai"));
const { windowsAiRuntimePath, windowsAiServer } = require(path.join(SRC, "windows-ai"));
const { dictationStats } = require("./stats");
const { importEmberSettings } = require("./ember-import");

const AI_CATALOG = aiCatalogForPlatform();

let settingsStore = null;
let settings = null;
let transcriptionModels = [];
let mainWindow = null;
let tray = null;
let hotkeyHelper = null;
let dictationOverlay = null;
let dictation = null;
let commandMode = null;
let dock = null;
let history = null;
let suggestions = null;
let aiModels = null;
let localAI = null;
let openRouterModels = null;
let quitting = false;

const transcribers = new TranscriberService({
  createTranscriber: (model) =>
    model.type === "phonon" ? new LivePhononTranscriber({ binaryPath: model.path }) : new LiveParakeetTranscriber({ app, modelPath: model.path }),
});
const modelManager = new ModelManager({ catalog: catalogForPlatform() });

// ── Settings ────────────────────────────────────────────────────────────────

function activeTranscriptionModel() {
  return (
    transcriptionModels.find((model) => model.id === settings?.transcriptionModelId) ||
    transcriptionModels.find((model) => model.realtime) ||
    transcriptionModels[0] ||
    null
  );
}

async function localModelPath() {
  const entry = AI_CATALOG.find((candidate) => candidate.id === settings?.localAiModelId);
  if (!entry || !aiModels || aiModels.isBusy(entry.id)) return null;
  const target = catalogTargetPath(entry, AI_MODELS_DIR);
  if (entry.install.kind === "gguf-llm") return fs.existsSync(target) ? target : null;
  return fs.existsSync(path.join(target, "config.json")) && fs.existsSync(path.join(target, "model.safetensors")) ? target : null;
}

async function applyAiTarget() {
  if (settings.aiProvider === "local") {
    const runtime = process.platform === "win32" ? windowsAiRuntimePath(app) : null;
    const ready = Boolean(localAI && (await localModelPath()) && runtime && fs.existsSync(runtime));
    settings.aiLocal = true;
    settings.aiEndpoint = ready ? await localAI.endpoint() : null;
    settings.aiKey = ready ? localAI.token : "";
  } else {
    settings.aiLocal = false;
    settings.aiEndpoint = null;
    settings.aiKey = settings.openRouterKey;
    localAI?.stop();
  }
}

async function loadSettings() {
  transcriptionModels = await detectTranscriptionModels(modelCandidates(), { isInstalling: (id) => modelManager.isBusy(id) });
  const persisted = settingsStore.runtime();
  if (!persisted.transcriptionModelId && transcriptionModels.length) {
    persisted.transcriptionModelId = transcriptionModels.find((model) => model.realtime)?.id || transcriptionModels[0].id;
  }
  settings = getSettings(persisted);
  await applyAiTarget();
  const entries = [...(settings.dictionary || [])];
  if (settings.speakerName && !entries.some((entry) => entry.term.toLowerCase() === settings.speakerName.toLowerCase())) {
    entries.push({ term: settings.speakerName, heardAs: [] });
  }
  settings.dictionaryEntries = entries;
  settings.vocabulary = vocabularyHint(entries.map((entry) => entry.term));
  const model = activeTranscriptionModel();
  if (model?.type === "whisper") settings.whisperModel = model.path;
}

async function refreshSettings() {
  await loadSettings();
  syncShortcuts();
  dock?.update();
  rebuildTray();
  send("settings:changed", publicSettings());
}

function publicSettings() {
  const { openRouterKey: _o, openAiKey: _a, groqKey: _g, aiKey: _k, aiEndpoint: _e, ...rest } = settings;
  return { ...settingsStore.publicState(), ...rest, aiReady: Boolean(settings.aiKey), ...loginItemState(), transcriptionModels };
}

function loginItemState() {
  if (process.platform === "win32") return require(path.join(SRC, "windows-login")).state(app);
  return { launchAtLogin: app.getLoginItemSettings().openAtLogin };
}

function setLaunchAtLogin(on) {
  if (process.platform === "win32") return require(path.join(SRC, "windows-login")).set(app, on);
  app.setLoginItemSettings({ openAtLogin: Boolean(on) });
}

// ── Dictation ───────────────────────────────────────────────────────────────

async function transcribe(input) {
  const samples = settings.dictationWhisper ? boostQuietSpeech(input) : input;
  const model = activeTranscriptionModel();
  if (!model) throw new Error("No speech model is installed. Open Settings to download one.");
  if (!model.realtime) {
    const wavPath = path.join(app.getPath("temp"), `bos-dictation-${Date.now()}.wav`);
    await fsp.writeFile(wavPath, encodeWav(samples), { mode: 0o600 });
    try {
      return await transcribeLocally(wavPath, { ...settings, whisperModel: model.path });
    } finally {
      await fsp.rm(wavPath, { force: true });
    }
  }
  const loading = transcribers.isLoading(model);
  if (loading) dictationOverlay?.show("transcribing", "Loading speech model…");
  const transcriber = await transcribers.acquire(model);
  if (loading) dictationOverlay?.show("transcribing");
  try {
    const pieces = model.type === "parakeet" ? splitForTranscription(samples) : [samples];
    const parts = [];
    for (const piece of pieces) parts.push((await transcriber.transcribe(piece)).trim());
    return parts.filter(Boolean).join(" ");
  } finally {
    await transcribers.release(model);
  }
}

const clipboardAccess = {
  snapshot() {
    const formats = clipboard.availableFormats();
    return {
      empty: formats.length === 0,
      text: clipboard.readText(),
      html: clipboard.readHTML(),
      rtf: clipboard.readRTF(),
      image: formats.some((format) => format.startsWith("image/")) ? clipboard.readImage() : null,
    };
  },
  writeText: (text) => clipboard.writeText(text),
  readText: () => clipboard.readText(),
  restore(snapshot) {
    if (snapshot.empty) return clipboard.clear();
    const data = {};
    if (snapshot.text) data.text = snapshot.text;
    if (snapshot.html) data.html = snapshot.html;
    if (snapshot.rtf) data.rtf = snapshot.rtf;
    if (snapshot.image && !snapshot.image.isEmpty()) data.image = snapshot.image;
    clipboard.write(data);
  },
};

function remember(entry) {
  if (!settings.dictationHistory || !history) return;
  void history.add(entry).then(() => send("history:changed"));
}

function ensureHotkeyHelper() {
  if (hotkeyHelper) return hotkeyHelper;
  hotkeyHelper = new HotkeyHelper({ binaryPath: hotkeyHelperPath(app) });
  hotkeyHelper.on("error", (error) => console.error("Hotkey helper:", error.message));
  const warmAi = () => settings?.aiLocal && settings.aiKey && settings.dictationCleanup === "ai" && void localAI?.warm();
  hotkeyHelper.on("down", warmAi);
  hotkeyHelper.on("status", () => send("dictation:status", dictationStatus()));
  hotkeyHelper.start();

  dictationOverlay = new DictationOverlay({
    getMicrophoneLabel: () => settings.microphoneLabel,
    getBottomInset: (display) => dock?.bottomInset(display) ?? 0,
  });
  dictation = new DictationController({
    helper: hotkeyHelper,
    overlay: dictationOverlay,
    transcribe,
    clean: async (text, focus) => {
      const style = styleFor(focus, { rules: settings.dictationStyleRules, presets: settings.dictationStylePresets });
      const result = await cleanDictation(text, settings, { style: style.instruction, styleName: style.name });
      if (result.fallback) console.warn(`Cleanup fell back to on-device rules: ${result.fallback}`);
      return result.text;
    },
    clipboard: clipboardAccess,
    getSettings: () => settings,
    preflight: () =>
      !settings
        ? `${PRODUCT} is still starting`
        : commandMode?.busy
          ? "Finish what you're saying first"
          : activeTranscriptionModel()
            ? null
            : "Download a speech model in Settings first",
  });
  dictation.on("result", ({ text, raw, app: target, secure }) => {
    if (!secure) remember({ text, raw, app: target, kind: "dictation" });
  });
  dictation.on("state", (state) => dock?.setState({ dictation: state }));
  dictation.on("error", (error) => console.error("Dictation failed:", error.message));

  commandMode = new CommandModeController({
    helper: hotkeyHelper,
    overlay: dictationOverlay,
    clipboard: clipboardAccess,
    transcribe,
    clean: async (text) => (await cleanDictation(text, { ...settings, dictationCleanup: "light" })).text,
    rewrite: ({ selection, instruction }) => rewriteSelection({ selection, instruction, settings }),
    getSettings: () => settings,
    isBusy: () => dictation?.state !== "idle",
    preflight: () => {
      if (!activeTranscriptionModel()) return "Download a speech model in Settings first";
      if (!settings.aiKey) return "Rewriting by voice needs AI: add a key or an on-device model in Settings";
      return null;
    },
  });
  commandMode.on("result", ({ instruction, after, app: target }) => remember({ text: after, app: target, kind: "edit", instruction }));
  commandMode.on("error", (error) => console.error("Rewrite failed:", error.message));
  return hotkeyHelper;
}

function syncShortcuts() {
  if (!settings.dictationEnabled && !settings.commandModeEnabled) {
    hotkeyHelper?.setHotkey(null);
    hotkeyHelper?.setHotkey(null, "command");
    void transcribers.keepWarm(null).catch(() => {});
  } else {
    const helper = ensureHotkeyHelper();
    helper.setHotkey(settings.dictationEnabled ? settings.dictationHotkey : null);
    helper.setHotkey(settings.commandModeEnabled ? settings.commandHotkey : null, "command");
    void dictationOverlay.preload();
    const model = activeTranscriptionModel();
    transcribers.keepWarm(model?.realtime ? model : null).catch((error) => console.error("Couldn't preload the speech model:", error.message));
  }
  dock?.setState({ hotkey: settings.dictationEnabled ? hotkeyLabel(settings.dictationHotkey) : "" });
  send("dictation:status", dictationStatus());
}

function dictationStatus() {
  return {
    enabled: Boolean(settings?.dictationEnabled),
    running: Boolean(hotkeyHelper?.child),
    accessibility: hotkeyHelper?.status.accessibility ?? null,
    tap: hotkeyHelper?.status.tap ?? null,
    message: hotkeyHelper?.status.message ?? null,
    hotkeyLabel: hotkeyLabel(settings?.dictationHotkey),
  };
}

// ── Windows ─────────────────────────────────────────────────────────────────

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function showMainWindow(page) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (page) send("app:open-page", page);
    return;
  }
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: PRODUCT,
    backgroundColor: "#121212",
    autoHideMenuBar: true,
    icon: path.join(__dirname, "icon.png"),
    webPreferences: { preload: path.join(SRC, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    // Test runs: BOS_SCREENSHOT=<file.png> saves the window once it has drawn, then quits.
    if (process.env.BOS_SCREENSHOT) {
      setTimeout(async () => {
        fs.writeFileSync(process.env.BOS_SCREENSHOT, (await mainWindow.webContents.capturePage()).toPNG());
        quitting = true;
        app.quit();
      }, Number(process.env.BOS_SCREENSHOT_DELAY_MS) || 2500);
    }
  });
  mainWindow.on("close", (event) => {
    // Closing the window keeps dictation running from the tray, like the shortcut expects.
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  page = process.env.BOS_PAGE || page;
  void mainWindow.loadFile(path.join(__dirname, "..", "renderer", "dist", "bos.html"), page ? { query: { page } } : undefined);
}

function rebuildTray() {
  if (!tray) return;
  const label = settings?.dictationEnabled ? `Dictate: ${hotkeyLabel(settings.dictationHotkey)}` : "Dictation is off";
  tray.setToolTip(PRODUCT);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label, enabled: false },
      { type: "separator" },
      { label: `Open ${PRODUCT}`, click: () => showMainWindow("home") },
      { label: "Settings", click: () => showMainWindow("settings") },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function startDock() {
  dock = new DictationDock({
    getSettings: () => settings,
    savePlacement: async (update) => {
      await settingsStore.save(update);
      await loadSettings();
    },
    onAction: (action) => {
      if (action === "notes") return void showMainWindow("home");
      if (!dictation || !settings?.dictationEnabled) return void showMainWindow("settings");
      dictation.toggle();
    },
  });
  dock.setState({ canRecord: false });
  dock.update();
}

// ── IPC: the subset of Ember's bridge the Bos window uses ───────────────────

ipcMain.handle("settings:get", async () => publicSettings());
ipcMain.handle("settings:save", async (_event, update) => {
  if (typeof update.launchAtLogin === "boolean") {
    setLaunchAtLogin(update.launchAtLogin);
    const { launchAtLogin: _launchAtLogin, ...rest } = update;
    update = rest;
    if (!Object.keys(update).length) return publicSettings();
  }
  const same = (a, b) => a && b && a.keyCode === b.keyCode && [...a.modifiers].sort().join() === [...b.modifiers].sort().join();
  const shortcuts = { dictationHotkey: settings.dictationHotkey, commandHotkey: settings.commandHotkey };
  for (const name of Object.keys(shortcuts)) {
    if (!update[name]) continue;
    const next = normalizeHotkey(update[name]);
    if (Object.entries(shortcuts).some(([other, current]) => other !== name && same(next, current))) {
      throw new Error("Dictate and Rewrite each need their own shortcut.");
    }
  }
  if (update.transcriptionModelId && !transcriptionModels.some((model) => model.id === update.transcriptionModelId)) {
    throw new Error("That speech model is no longer installed.");
  }
  await settingsStore.save(update);
  await refreshSettings();
  return publicSettings();
});

ipcMain.handle("dictation:status", async () => dictationStatus());
ipcMain.handle("dictation:capture-hotkey", async () => {
  const hotkey = await ensureHotkeyHelper().capture();
  return hotkey ? { hotkey, label: hotkeyLabel(hotkey) } : null;
});
ipcMain.handle("dictation:cancel-capture", async () => hotkeyHelper?.cancelCapture());

function modelListState() {
  const active = activeTranscriptionModel();
  return {
    selectedId: active?.id || "",
    installed: transcriptionModels,
    catalog: modelManager.catalog().map((entry) => {
      const installed = transcriptionModels.find((model) => model.catalogId === entry.id);
      return {
        id: entry.id,
        label: entry.label,
        source: entry.source,
        languages: entry.languages,
        realtime: entry.realtime,
        sizeLabel: entry.sizeLabel,
        detail: entry.detail,
        recommended: Boolean(entry.recommended),
        installedModelId: installed?.id || null,
        progress: modelManager.status(entry.id),
      };
    }),
  };
}
ipcMain.handle("models:list", async () => modelListState());
ipcMain.handle("models:install", async (_event, id) => {
  modelManager.install(id).catch((error) => console.error(`Model install failed (${id}):`, error));
  return true;
});
ipcMain.handle("models:cancel", async (_event, id) => modelManager.cancel(id));
ipcMain.handle("models:remove", async (_event, id) => {
  const selected = activeTranscriptionModel();
  await modelManager.remove(id);
  if (selected?.catalogId === id) await settingsStore.save({ transcriptionModelId: "" });
  await refreshSettings();
  return modelListState();
});
ipcMain.handle("models:select", async (_event, modelId) => {
  if (!transcriptionModels.some((model) => model.id === modelId)) throw new Error("That speech model isn't installed.");
  await settingsStore.save({ transcriptionModelId: modelId });
  await refreshSettings();
  const state = modelListState();
  send("models:changed", state);
  return state;
});

async function aiModelState() {
  const runtime = process.platform === "win32" ? windowsAiRuntimePath(app) : null;
  return {
    selectedId: settings?.localAiModelId,
    runtime: Boolean(runtime && fs.existsSync(runtime)),
    runtimeShared: false,
    engine: "llama.cpp",
    models: AI_CATALOG.map((entry) => {
      const target = catalogTargetPath(entry, AI_MODELS_DIR);
      return {
        id: entry.id,
        label: entry.label,
        source: entry.source,
        sizeLabel: entry.sizeLabel,
        detail: entry.detail,
        installed: !aiModels?.isBusy(entry.id) && fs.existsSync(entry.install.single ? target : path.join(target, "model.safetensors")),
        progress: aiModels?.status(entry.id) || null,
      };
    }),
  };
}
ipcMain.handle("ai-models:list", async () => aiModelState());
ipcMain.handle("ai-models:install", async (_event, id) => {
  void aiModels.install(String(id)).catch((error) => console.error("On-device model install failed:", error.message));
  return aiModelState();
});
ipcMain.handle("ai-models:cancel", async (_event, id) => {
  aiModels.cancel(String(id));
  return aiModelState();
});
ipcMain.handle("ai-models:remove", async (_event, id) => {
  await aiModels.remove(String(id));
  await refreshSettings();
  return aiModelState();
});
ipcMain.handle("openrouter:list-models", async () => {
  if (openRouterModels && Date.now() - openRouterModels.loadedAt < 10 * 60 * 1000) return openRouterModels.models;
  const response = await fetch("https://openrouter.ai/api/v1/models", {
    headers: settings.openRouterKey ? { Authorization: `Bearer ${settings.openRouterKey}` } : undefined,
  });
  if (!response.ok) throw new Error(`OpenRouter model list failed (${response.status}).`);
  const payload = await response.json();
  const models = (payload.data || [])
    .filter((model) => model.id && model.name)
    .map((model) => ({ id: model.id, name: model.name, provider: model.id.split("/")[0], contextLength: model.context_length || null }))
    .sort((left, right) => left.name.localeCompare(right.name));
  openRouterModels = { loadedAt: Date.now(), models };
  return models;
});

ipcMain.handle("apps:installed", async () => []);
ipcMain.handle("voices:names", async () => []);
ipcMain.handle("dictionary:suggestions", async () => (suggestions ? suggestions.list() : []));
ipcMain.handle("dictionary:suggestion", async (_event, term, accepted) => {
  await suggestions?.take(String(term || ""), { dismiss: !accepted });
  return true;
});
ipcMain.handle("wispr:available", async () => {
  const file = wisprImport.wisprDatabasePath();
  return Boolean(file && fs.existsSync(file));
});
ipcMain.handle("wispr:read", async () => {
  try {
    return { ...wisprImport.readWispr() };
  } catch (error) {
    console.error("[wispr] import failed", error);
    return { error: "Couldn't read Wispr Flow's data. Quit Wispr Flow and try again." };
  }
});

ipcMain.handle("history:list", async (_event, query) => history.list({ query: String(query || "") }));
ipcMain.handle("history:copy", async (_event, id) => {
  const entry = await history.get(String(id));
  if (entry) clipboard.writeText(entry.text);
  return Boolean(entry);
});
ipcMain.handle("history:remove", async (_event, id) => {
  await history.remove(String(id));
  send("history:changed");
  return true;
});
ipcMain.handle("history:clear", async () => {
  await history.clear();
  send("history:changed");
  return true;
});
ipcMain.handle("bos:stats", async () => dictationStats(await history.all(), { now: new Date() }));
// Ember listening for the same shortcut would type every dictation twice.
ipcMain.handle("bos:ember-conflict", async () => {
  if (process.platform !== "win32" || !settings?.dictationEnabled) return false;
  const running = await new Promise((resolve) =>
    require("node:child_process").execFile("tasklist", ["/FI", "IMAGENAME eq Ember.exe", "/NH"], { windowsHide: true }, (error, stdout) =>
      resolve(!error && /Ember\.exe/i.test(stdout)),
    ),
  );
  if (!running) return false;
  try {
    const ember = JSON.parse(await fsp.readFile(path.join(app.getPath("appData"), "local-meeting-notes", "settings.json"), "utf8"));
    return ember.dictationEnabled !== false;
  } catch {
    return false;
  }
});

// ── Start ───────────────────────────────────────────────────────────────────

app.on("second-instance", () => showMainWindow());
app.on("before-quit", () => {
  quitting = true;
});
app.on("window-all-closed", () => {
  // Stays in the tray.
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  loadEnvironment(app.getAppPath());
  settingsStore = new SettingsStore({
    filePath: path.join(app.getPath("userData"), "settings.json"),
    safeStorage,
    defaults: getSettings(),
  });
  await settingsStore.load();
  // First run: bring over your shortcut, dictionary, snippets and style rules from Ember.
  const imported = await importEmberSettings({
    settingsStore,
    emberSettingsPath: path.join(app.getPath("appData"), "local-meeting-notes", "settings.json"),
  }).catch((error) => {
    console.warn("Couldn't bring settings over from Ember:", error.message);
    return false;
  });
  if (imported) console.log("Brought settings over from Ember.");

  history = new DictationHistory(path.join(app.getPath("userData"), "dictation-history.json"));
  suggestions = new DictionarySuggestions(path.join(app.getPath("userData"), "dictionary-suggestions.json"));
  aiModels = new ModelManager({ catalog: AI_CATALOG, modelsDir: AI_MODELS_DIR });
  aiModels.on("progress", (progress) => send("ai-models:progress", progress));
  aiModels.on("changed", async () => {
    await refreshSettings();
    send("ai-models:changed", await aiModelState());
  });
  localAI = new LocalAI({
    getServer: process.platform === "win32" ? (options) => windowsAiServer(windowsAiRuntimePath(app), options) : null,
    getModelPath: () => localModelPath(),
  });
  modelManager.on("progress", (progress) => send("models:progress", progress));
  modelManager.on("changed", async () => {
    await refreshSettings();
    send("models:changed", modelListState());
  });

  await loadSettings();
  syncShortcuts();

  const iconPath = path.join(__dirname, "tray.png");
  tray = new Tray(fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty());
  tray.on("click", () => showMainWindow());
  rebuildTray();
  startDock();

  // Started at login (Ember's login flag is shared by windows-login.js): stay in the tray.
  const hidden = process.argv.includes("--hidden") || process.argv.includes("--ember-login");
  if (!hidden) showMainWindow(transcriptionModels.length ? "home" : "speech");
});

app.on("will-quit", () => {
  hotkeyHelper?.stop?.();
  localAI?.stop();
  void transcribers.keepWarm(null).catch(() => {});
});
