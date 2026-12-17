const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");

function runCommand(command, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(signal ? { signal } : {}) });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-20000);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-20000);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with code ${code}: ${stderr || stdout}`));
    });
  });
}

async function fileBlob(filePath, type) {
  if (typeof fs.openAsBlob === "function") return fs.openAsBlob(filePath, { type });
  return new Blob([await fsp.readFile(filePath)], { type });
}

async function requestApiTranscript({ audioPath, endpoint, key, model, provider, responseFormat = "json", language = null }) {
  if (!key) throw new Error(`${provider} transcription requires an API key.`);

  const form = new FormData();
  form.set("model", model);
  form.set("response_format", responseFormat);
  if (responseFormat === "verbose_json") form.set("timestamp_granularities[]", "segment");
  if (language) form.set("language", language);
  form.set("file", await fileBlob(audioPath, "audio/webm"), path.basename(audioPath));

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1000);
    throw new Error(`${provider} transcription failed (${response.status}): ${detail}`);
  }

  const payload = await response.json();
  if (!payload.text?.trim()) throw new Error(`${provider} returned an empty transcript.`);
  return payload;
}

async function transcribeWithApi(options) {
  return (await requestApiTranscript(options)).text.trim();
}

// Whisper's markers for no speech ("[BLANK_AUDIO]", "(silence)", "[Music]") aren't lines.
function speechText(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return /^[[(][^\])]*[\])]$/.test(clean) ? "" : clean;
}

// whisper.cpp's -oj output → [{ start, end, text }] in seconds.
function segmentsFromWhisperJson(json) {
  return (json?.transcription || [])
    .map((item) => ({
      start: (Number(item.offsets?.from) || 0) / 1000,
      end: (Number(item.offsets?.to) || 0) / 1000,
      text: speechText(item.text),
    }))
    .filter((segment) => segment.text);
}

// An OpenAI-style verbose_json reply → [{ start, end, text }] in seconds.
function segmentsFromApi(payload) {
  if (!Array.isArray(payload?.segments)) {
    const text = speechText(payload?.text);
    return text ? [{ start: 0, end: 0, text }] : [];
  }
  return payload.segments
    .map((item) => ({ start: Number(item.start) || 0, end: Number(item.end) || 0, text: speechText(item.text) }))
    .filter((segment) => segment.text);
}

// language: an ISO code whisper.cpp should use, or null to let it detect (-l auto).
async function transcribeLocally(audioPath, settings, { timed = false, language = null, run = runCommand } = {}) {
  if (!settings.whisperModel) {
    throw new Error(
      "The whisper.cpp medium model is missing. Run npm run setup:local or set WHISPER_MODEL in .env.",
    );
  }

  const wavPath = `${audioPath}.16khz.wav`;
  const outputBase = `${audioPath}.transcript`;
  const outputPath = `${outputBase}.${timed ? "json" : "txt"}`;

  try {
    await run(settings.ffmpegBinary, [
      "-y",
      "-i",
      audioPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      wavPath,
    ]);

    await run(settings.whisperBinary, [
      "-m",
      settings.whisperModel,
      "-f",
      wavPath,
      "-l",
      language || "auto",
      ...(timed ? ["-oj"] : ["-otxt"]),
      "-of",
      outputBase,
      ...(timed ? [] : ["-nt"]),
      "-np",
    ]);

    if (timed) return segmentsFromWhisperJson(JSON.parse(await fsp.readFile(outputPath, "utf8")));
    const transcript = (await fsp.readFile(outputPath, "utf8")).trim();
    if (!transcript) throw new Error("whisper.cpp returned an empty transcript.");
    return transcript;
  } finally {
    await Promise.allSettled([fsp.rm(wavPath, { force: true }), fsp.rm(outputPath, { force: true })]);
  }
}

const DETECT_SECONDS = 30; // whisper decides the language from its first 30 s window

/**
 * The language spoken in `audioPath`, detected once with whisper.cpp (-dl) on the first 30 s after
 * any leading silence, or null when there's no local model or nothing was detected. Lets a
 * meeting's two tracks be transcribed in the same language instead of guessing on each.
 */
async function detectLanguage(audioPath, settings, { run = runCommand } = {}) {
  if (!settings.whisperModel || !settings.whisperBinary || !settings.ffmpegBinary) return null;
  const wavPath = `${audioPath}.language.16khz.wav`;
  try {
    await run(settings.ffmpegBinary, [
      "-y",
      "-i",
      audioPath,
      "-vn",
      "-af",
      "silenceremove=start_periods=1:start_threshold=-45dB",
      "-t",
      String(DETECT_SECONDS),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      wavPath,
    ]);
    const { stdout = "", stderr = "" } = (await run(settings.whisperBinary, ["-m", settings.whisperModel, "-f", wavPath, "-l", "auto", "-dl", "-np"])) || {};
    const match = /auto-detected language:\s*([a-z]{2,3})\b/i.exec(`${stderr}\n${stdout}`);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  } finally {
    await fsp.rm(wavPath, { force: true }).catch(() => {});
  }
}

function providerOrder(settings) {
  if (settings.transcriptionProvider !== "auto") return [settings.transcriptionProvider];

  const providers = [];
  if (settings.groqKey) providers.push("groq");
  if (settings.openAiKey) providers.push("openai");
  providers.push("local");
  return providers;
}

const API_PROVIDERS = {
  groq: {
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    keyName: "groqKey",
    model: "whisper-large-v3-turbo",
    provider: "Groq Whisper",
    label: "Groq Whisper (whisper-large-v3-turbo)",
  },
  openai: {
    endpoint: "https://api.openai.com/v1/audio/transcriptions",
    keyName: "openAiKey",
    model: "whisper-1",
    provider: "OpenAI Whisper",
    label: "OpenAI Whisper (whisper-1)",
  },
};

// Tries each provider in turn. timed: segments with start/end seconds instead of plain text.
// language: passed to the provider instead of detecting per file; label: the progress text to show.
async function transcribeWith(audioPath, settings, onProgress, { timed, language = null, label = null, run = runCommand }) {
  const failures = [];

  for (const provider of providerOrder(settings)) {
    try {
      onProgress(label || `Transcribing with ${provider === "local" ? "whisper.cpp medium" : provider}…`);
      const api = API_PROVIDERS[provider];
      if (api) {
        const options = { audioPath, endpoint: api.endpoint, key: settings[api.keyName], model: api.model, provider: api.provider };
        return timed
          ? { segments: segmentsFromApi(await requestApiTranscript({ ...options, responseFormat: "verbose_json", language })), provider: api.label }
          : { text: await transcribeWithApi(options), provider: api.label };
      }
      if (provider === "local") {
        const name = `whisper.cpp (${path.basename(settings.whisperModel || "ggml-medium.bin")})`;
        return timed
          ? { segments: await transcribeLocally(audioPath, settings, { timed: true, language, run }), provider: name }
          : { text: await transcribeLocally(audioPath, settings), provider: name };
      }
      throw new Error(`Unknown transcription provider: ${provider}`);
    } catch (error) {
      failures.push(`${provider}: ${error.message}`);
    }
  }

  throw new Error(`All transcription providers failed. ${failures.join(" | ")}`);
}

async function transcribeAudio(audioPath, settings, onProgress = () => {}) {
  return transcribeWith(audioPath, settings, onProgress, { timed: false });
}

// One track of a meeting, with each segment's time so tracks can be merged. options: { language,
// label, run } (see transcribeWith).
async function transcribeSegments(audioPath, settings, onProgress = () => {}, options = {}) {
  return transcribeWith(audioPath, settings, onProgress, { ...options, timed: true });
}

module.exports = {
  runCommand,
  transcribeAudio,
  transcribeSegments,
  transcribeLocally,
  detectLanguage,
  segmentsFromWhisperJson,
  segmentsFromApi,
};
