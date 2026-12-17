const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { trackPaths, mergeTrackTranscripts, transcribeMeetingAudio, dropBleedSegments, tokenSimilarity } = require("../src/meeting-tracks");

test("track files sit beside the mixed audio", () => {
  const audioPath = path.join("notes", "2026-12-16-0900-2.webm");
  assert.deepEqual(trackPaths(audioPath), {
    me: path.join("notes", "2026-12-16-0900-2.me.webm"),
    them: path.join("notes", "2026-12-16-0900-2.them.webm"),
  });
});

test("lines from both tracks are labelled and ordered by when they were said", () => {
  const text = mergeTrackTranscripts([
    {
      speaker: "Hayden",
      segments: [
        { start: 0.5, end: 2, text: " Hi, can you hear me?" },
        { start: 6, end: 8, text: "Great, let's start." },
        { start: 8.2, end: 9, text: "First item." },
      ],
    },
    {
      speaker: "Remote speaker",
      segments: [
        { start: 2.5, end: 5, text: "Yes, loud and clear." },
        { start: 10, end: 12, text: "  " },
        { start: 12, end: 14, text: "Sounds good." },
      ],
    },
  ]);
  assert.equal(
    text,
    [
      "Hayden: Hi, can you hear me?",
      "Remote speaker: Yes, loud and clear.",
      "Hayden: Great, let's start. First item.",
      "Remote speaker: Sounds good.",
    ].join("\n"),
  );
});

async function meetingDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ember-tracks-"));
  const audioPath = path.join(dir, "2026-12-16-0900.webm");
  await fs.writeFile(audioPath, "mixed");
  return { dir, audioPath };
}

test("with both track files, each is transcribed and labelled you versus the remote side", async () => {
  const { dir, audioPath } = await meetingDir();
  const { me, them } = trackPaths(audioPath);
  await fs.writeFile(me, "mic");
  await fs.writeFile(them, "system");
  const seen = [];
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: { speakerName: "Hayden" },
    transcribe: async () => assert.fail("mixed file should not be used"),
    transcribeSegments: async (file) => {
      seen.push(path.basename(file));
      return file === me
        ? { provider: "whisper.cpp (ggml-medium.bin)", segments: [{ start: 0, end: 1, text: "Hello." }] }
        : { provider: "whisper.cpp (ggml-medium.bin)", segments: [{ start: 1.5, end: 3, text: "Hi there." }] };
    },
  });
  assert.deepEqual(seen.sort(), ["2026-12-16-0900.me.webm", "2026-12-16-0900.them.webm"]);
  assert.equal(result.text, "Hayden: Hello.\nRemote speaker: Hi there.");
  assert.equal(result.provider, "whisper.cpp (ggml-medium.bin), separate tracks");
  await fs.rm(dir, { recursive: true, force: true });
});

test("without track files the mixed recording is transcribed as before", async () => {
  const { dir, audioPath } = await meetingDir();
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: { speakerName: "Hayden" },
    transcribe: async (file) => ({ text: `mixed ${path.basename(file)}`, provider: "Groq Whisper" }),
    transcribeSegments: async () => assert.fail("tracks are absent"),
  });
  assert.deepEqual(result, { text: "mixed 2026-12-16-0900.webm", provider: "Groq Whisper" });
  await fs.rm(dir, { recursive: true, force: true });
});

test("an empty or missing track falls back to the mixed recording", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "");
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: {},
    transcribe: async () => ({ text: "mixed", provider: "local" }),
    transcribeSegments: async () => assert.fail("one track is empty"),
  });
  assert.equal(result.text, "mixed");
  await fs.rm(dir, { recursive: true, force: true });
});

test("if per-track transcription fails, the mixed recording is used", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: {},
    transcribe: async () => ({ text: "mixed", provider: "local" }),
    transcribeSegments: async () => {
      throw new Error("whisper broke");
    },
  });
  assert.equal(result.text, "mixed");
  await fs.rm(dir, { recursive: true, force: true });
});

test("you are called Me when no speaker name is set", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: {},
    transcribe: async () => assert.fail("tracks exist"),
    transcribeSegments: async (file) => ({
      provider: "x",
      segments: file.endsWith(".me.webm") ? [{ start: 0, end: 1, text: "Yo." }] : [],
    }),
  });
  assert.equal(result.text, "Me: Yo.");
  await fs.rm(dir, { recursive: true, force: true });
});

test("tracks with no speech at all fall back to the mixed recording", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: {},
    transcribe: async () => ({ text: "mixed", provider: "local" }),
    transcribeSegments: async () => ({ provider: "x", segments: [] }),
  });
  assert.equal(result.text, "mixed");
  await fs.rm(dir, { recursive: true, force: true });
});

test("whisper.cpp JSON and Whisper API segments become timed segments in seconds", () => {
  const { segmentsFromWhisperJson, segmentsFromApi } = require("../src/transcription");
  assert.deepEqual(
    segmentsFromWhisperJson({
      transcription: [
        { offsets: { from: 0, to: 1500 }, text: " Hello there." },
        { offsets: { from: 1500, to: 4200 }, text: " [BLANK_AUDIO]" },
        { offsets: { from: 4200, to: 6000 }, text: " Next." },
      ],
    }),
    [
      { start: 0, end: 1.5, text: "Hello there." },
      { start: 4.2, end: 6, text: "Next." },
    ],
  );
  assert.deepEqual(segmentsFromApi({ text: "a b", segments: [{ start: 1, end: 2, text: " a" }, { start: 3, end: 4, text: "b " }] }), [
    { start: 1, end: 2, text: "a" },
    { start: 3, end: 4, text: "b" },
  ]);
  // No segments in the reply: the whole text as one line at the start.
  assert.deepEqual(segmentsFromApi({ text: " just text " }), [{ start: 0, end: 0, text: "just text" }]);
});

test("track streams open beside the mixed file, append chunks and drop empty tracks on close", async () => {
  const { openTrackStreams, writeTrackChunk, closeTrackStreams } = require("../src/meeting-tracks");
  const { dir, audioPath } = await meetingDir();
  const streams = await openTrackStreams(audioPath);
  assert.deepEqual(Object.keys(streams).sort(), ["me", "them"]);
  assert.equal(await writeTrackChunk(streams, "me", new Uint8Array([1, 2, 3]).buffer), true);
  assert.equal(await writeTrackChunk(streams, "nobody", new Uint8Array([1]).buffer), false);
  await closeTrackStreams(streams);
  assert.deepEqual(await fs.readFile(trackPaths(audioPath).me), Buffer.from([1, 2, 3]));
  // Nothing arrived for the system track: no empty file is left to confuse transcription or sync.
  assert.deepEqual((await fs.readdir(dir)).sort(), ["2026-12-16-0900.me.webm", "2026-12-16-0900.webm"]);
  await fs.rm(dir, { recursive: true, force: true });
});

test("a track file that can't be opened is skipped and the other still records", async () => {
  const { openTrackStreams, closeTrackStreams } = require("../src/meeting-tracks");
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).them, "left over");
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const streams = await openTrackStreams(audioPath);
    assert.deepEqual(Object.keys(streams), ["me"]);
    await closeTrackStreams(streams);
  } finally {
    console.warn = original;
  }
  assert.match(warnings.join("\n"), /them track/);
  assert.equal(await fs.readFile(trackPaths(audioPath).them, "utf8"), "left over");
  await fs.rm(dir, { recursive: true, force: true });
});

test("discarding track streams removes their files", async () => {
  const { openTrackStreams, discardTrackStreams } = require("../src/meeting-tracks");
  const { dir, audioPath } = await meetingDir();
  const streams = await openTrackStreams(audioPath);
  await discardTrackStreams(streams);
  assert.deepEqual(await fs.readdir(dir), ["2026-12-16-0900.webm"]);
  await fs.rm(dir, { recursive: true, force: true });
});

test("an in-person meeting uses the mixed recording even if track files exist", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const tracksUsed = [];
  const result = await transcribeMeetingAudio({
    audioPath,
    inPerson: true,
    settings: { speakerName: "Hayden" },
    transcribe: async () => ({ text: "mixed", provider: "local" }),
    // In person everyone is on the microphone, so there is no Me / Them split to transcribe.
    transcribeSegments: async (file) => {
      tracksUsed.push(file);
      return { provider: "x", segments: [{ start: 0, end: 1, text: "Hello." }] };
    },
  });
  assert.deepEqual(tracksUsed, []);
  assert.deepEqual(result, { text: "mixed", provider: "local" });
  await fs.rm(dir, { recursive: true, force: true });
});

test("processMeeting passes inPerson through to the transcript", async () => {
  const meetingTracks = require("../src/meeting-tracks");
  const original = meetingTracks.transcribeMeetingAudio;
  const seen = [];
  meetingTracks.transcribeMeetingAudio = async (options) => {
    seen.push(options.inPerson);
    throw new Error("stop here");
  };
  delete require.cache[require.resolve("../src/process-meeting")];
  try {
    const { processMeeting } = require("../src/process-meeting");
    await assert.rejects(processMeeting({ audioPath: "x.webm", settings: {}, inPerson: true, onProgress() {} }), /stop here/);
  } finally {
    meetingTracks.transcribeMeetingAudio = original;
    delete require.cache[require.resolve("../src/process-meeting")];
  }
  assert.deepEqual(seen, [true]);
});

test("token similarity is the Jaccard index of normalized words", () => {
  assert.equal(tokenSimilarity("Can you hear me?", "can you HEAR me"), 1);
  assert.equal(tokenSimilarity("the quarterly numbers look good", "the numbers look good"), 0.8);
  assert.equal(tokenSimilarity("hello there", "goodbye now"), 0);
  assert.equal(tokenSimilarity("", "anything"), 0);
});

test("a Me line that repeats an overlapping Them line is speaker bleed and is dropped", () => {
  const them = [{ start: 10, end: 14, text: "Let's look at the quarterly numbers first." }];
  const kept = dropBleedSegments(
    [
      { start: 2, end: 4, text: "Morning everyone." },
      // Same words, same time: the call's audio picked up by your microphone.
      { start: 10.5, end: 14.2, text: "let's look at the quarterly numbers" },
      { start: 15, end: 17, text: "Sounds good to me." },
    ],
    them,
  );
  assert.deepEqual(kept.map((segment) => segment.text), ["Morning everyone.", "Sounds good to me."]);
});

test("bleed needs both a 50% time overlap and similar text", () => {
  const them = [{ start: 10, end: 14, text: "Let's look at the quarterly numbers first." }];
  // Overlapping but different words: you talking over them.
  assert.equal(dropBleedSegments([{ start: 10, end: 14, text: "Sorry, can I jump in here?" }], them).length, 1);
  // Same words, but at another time: you repeating them back.
  assert.equal(dropBleedSegments([{ start: 30, end: 34, text: "Let's look at the quarterly numbers first." }], them).length, 1);
  // Under half of the Me line overlaps.
  assert.equal(dropBleedSegments([{ start: 12.5, end: 16, text: "Let's look at the quarterly numbers first." }], them).length, 1);
  // Exactly half overlaps: dropped.
  assert.equal(dropBleedSegments([{ start: 12, end: 16, text: "Let's look at the quarterly numbers first." }], them).length, 0);
  // Too few words in common (3 of 7 distinct words, 0.43): kept.
  assert.equal(dropBleedSegments([{ start: 10, end: 14, text: "look at the budget today please" }], [{ start: 10, end: 14, text: "look at the numbers" }]).length, 1);
});

test("per-track transcripts drop Me lines that are bleed from the Them track", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: { speakerName: "Hayden" },
    transcribe: async () => assert.fail("tracks exist"),
    transcribeSegments: async (file) => ({
      provider: "x",
      segments: file.endsWith(".me.webm")
        ? [{ start: 0, end: 1, text: "Hi." }, { start: 2, end: 4, text: "Can you all see my screen?" }]
        : [{ start: 2, end: 4, text: "Can you all see my screen?" }],
    }),
  });
  assert.equal(result.text, "Hayden: Hi.\nRemote speaker: Can you all see my screen?");
  await fs.rm(dir, { recursive: true, force: true });
});

test("per-track Whisper detects the language once on the mixed file and passes it to both tracks", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const detected = [];
  const runs = [];
  const progress = [];
  const result = await transcribeMeetingAudio({
    audioPath,
    settings: { speakerName: "Hayden" },
    onProgress: (message) => progress.push(message),
    transcribe: async () => assert.fail("tracks exist"),
    detectLanguage: async (file) => {
      detected.push(path.basename(file));
      return "de";
    },
    transcribeSegments: async (file, _settings, onProgress, options) => {
      runs.push([path.basename(file), options.language]);
      onProgress(options.label);
      return { provider: "x", segments: [{ start: file.endsWith(".me.webm") ? 0 : 2, end: 1, text: "Hallo." }] };
    },
  });
  assert.deepEqual(detected, ["2026-12-16-0900.webm"]);
  assert.deepEqual(runs, [
    ["2026-12-16-0900.me.webm", "de"],
    ["2026-12-16-0900.them.webm", "de"],
  ]);
  assert.ok(progress.includes("Transcribing your side…"));
  assert.ok(progress.includes("Transcribing their side…"));
  assert.equal(result.text, "Hayden: Hallo.\nRemote speaker: Hallo.");
  await fs.rm(dir, { recursive: true, force: true });
});

test("when the language can't be detected each track runs with auto detection", async () => {
  const { dir, audioPath } = await meetingDir();
  await fs.writeFile(trackPaths(audioPath).me, "mic");
  await fs.writeFile(trackPaths(audioPath).them, "system");
  const languages = [];
  await transcribeMeetingAudio({
    audioPath,
    settings: {},
    transcribe: async () => assert.fail("tracks exist"),
    detectLanguage: async () => {
      throw new Error("no whisper.cpp here");
    },
    transcribeSegments: async (_file, _settings, _onProgress, options) => {
      languages.push(options.language);
      return { provider: "x", segments: [{ start: 0, end: 1, text: "Hi." }] };
    },
  });
  assert.deepEqual(languages, [null, null]);
  await fs.rm(dir, { recursive: true, force: true });
});

test("whisper.cpp language detection reads the auto-detected code from the first speech", async () => {
  const { detectLanguage } = require("../src/transcription");
  const { dir, audioPath } = await meetingDir();
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command === "whisper") return { stdout: "", stderr: "whisper_full_with_state: auto-detected language: fr (p = 0.981)\n" };
    return { stdout: "", stderr: "" };
  };
  const settings = { ffmpegBinary: "ffmpeg", whisperBinary: "whisper", whisperModel: "ggml-medium.bin" };
  assert.equal(await detectLanguage(audioPath, settings, { run }), "fr");
  const [ffmpeg, whisper] = calls;
  assert.equal(ffmpeg[0], "ffmpeg");
  assert.ok(ffmpeg[1].join(" ").includes("silenceremove"), "skips leading silence");
  assert.ok(ffmpeg[1].includes("-t"), "only a short clip is converted");
  assert.deepEqual(whisper[1].slice(whisper[1].indexOf("-l"), whisper[1].indexOf("-l") + 2), ["-l", "auto"]);
  assert.ok(whisper[1].includes("-dl"));
  assert.equal(await detectLanguage(audioPath, { ...settings, whisperModel: "" }, { run }), null, "no local model: nothing to detect with");
  assert.equal(await detectLanguage(audioPath, settings, { run: async () => ({ stdout: "", stderr: "nothing useful" }) }), null);
  await fs.rm(dir, { recursive: true, force: true });
});

test("a track run with a known language passes it to whisper.cpp instead of -l auto, with the side's progress text", async () => {
  const { transcribeSegments } = require("../src/transcription");
  const { dir, audioPath } = await meetingDir();
  let whisperArgs = null;
  const run = async (command, args) => {
    if (command === "whisper") {
      whisperArgs = args;
      const base = args[args.indexOf("-of") + 1];
      await fs.writeFile(`${base}.json`, JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: " Bonjour." }] }));
    }
    return { stdout: "", stderr: "" };
  };
  const progress = [];
  const result = await transcribeSegments(
    audioPath,
    { transcriptionProvider: "local", ffmpegBinary: "ffmpeg", whisperBinary: "whisper", whisperModel: "ggml-medium.bin" },
    (message) => progress.push(message),
    { language: "fr", label: "Transcribing your side…", run },
  );
  assert.deepEqual(whisperArgs.slice(whisperArgs.indexOf("-l"), whisperArgs.indexOf("-l") + 2), ["-l", "fr"]);
  assert.deepEqual(result.segments, [{ start: 0, end: 1, text: "Bonjour." }]);
  assert.deepEqual(progress, ["Transcribing your side…"]);
  await fs.rm(dir, { recursive: true, force: true });
});
