// A meeting's separate Me / Them tracks: <stem>.me.webm (your microphone, echo-cancelled where
// available) and <stem>.them.webm (system audio), saved beside the mixed <stem>.webm. After a call
// each is transcribed on its own, so every line is known to be you or the other side, then merged
// by time.
//
// Intentionally cross-platform: macOS meetings get the separate tracks too (the same person uses
// both machines). Nothing else changes on macOS: per-app call audio (process loopback) is
// Windows-only, the Me track there is the same raw microphone as before, and without both track
// files the transcript is the mixed recording's, in its previous (unlabelled) format.

const fs = require("node:fs");
const fsp = require("node:fs/promises");

const REMOTE_SPEAKER = "Remote speaker";

function trackPaths(audioPath) {
  const base = String(audioPath).replace(/\.webm$/i, "");
  return { me: `${base}.me.webm`, them: `${base}.them.webm` };
}

async function nonEmpty(filePath) {
  const stat = await fsp.stat(filePath).catch(() => null);
  return Boolean(stat?.isFile() && stat.size > 0);
}

// Both tracks, or null when either is missing or empty (then the mixed file is the only full record).
async function existingTracks(audioPath) {
  const paths = trackPaths(audioPath);
  return (await nonEmpty(paths.me)) && (await nonEmpty(paths.them)) ? paths : null;
}

const BLEED_OVERLAP = 0.5; // share of the Me line's time that a Them line covers
const BLEED_SIMILARITY = 0.6; // token Jaccard index of the two lines

function tokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f'\u2019]/g, "")
      .match(/[\p{L}\p{N}]+/gu) || [],
  );
}

// The Jaccard index of two lines' normalized words (0 when either has none).
function tokenSimilarity(left, right) {
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

// How much of `segment`'s time `other` covers, 0..1. A zero-length segment counts as covered when
// it falls inside the other one.
function overlapShare(segment, other) {
  const start = Number(segment.start) || 0;
  const end = Math.max(start, Number(segment.end) || 0);
  const otherStart = Number(other.start) || 0;
  const otherEnd = Math.max(otherStart, Number(other.end) || 0);
  if (end === start) return start >= otherStart && start <= otherEnd && otherEnd > otherStart ? 1 : 0;
  return Math.max(0, Math.min(end, otherEnd) - Math.max(start, otherStart)) / (end - start);
}

/**
 * Drops the Me segments that are the call's audio heard by your microphone: a Me line at least
 * half covered in time by a Them line with similar words (token Jaccard >= 0.6). Talking over the
 * other side, or repeating their words later, is kept.
 */
function dropBleedSegments(mine, theirs) {
  return (mine || []).filter(
    (segment) => !(theirs || []).some((other) => overlapShare(segment, other) >= BLEED_OVERLAP && tokenSimilarity(segment.text, other.text) >= BLEED_SIMILARITY),
  );
}

/**
 * tracks: [{ speaker, segments: [{ start, end, text }] }] → "Speaker: text" lines in time order.
 * Back-to-back segments from the same speaker join into one line.
 */
function mergeTrackTranscripts(tracks) {
  const lines = [];
  tracks.forEach(({ speaker, segments }, order) => {
    for (const segment of segments || []) {
      const text = String(segment.text || "").replace(/\s+/g, " ").trim();
      if (text) lines.push({ speaker, text, start: Number(segment.start) || 0, order });
    }
  });
  lines.sort((left, right) => left.start - right.start || left.order - right.order);
  const merged = [];
  for (const line of lines) {
    const previous = merged[merged.length - 1];
    if (previous && previous.speaker === line.speaker) previous.text += ` ${line.text}`;
    else merged.push({ speaker: line.speaker, text: line.text });
  }
  return merged.map((line) => `${line.speaker}: ${line.text}`).join("\n");
}

/**
 * The post-call transcript. With both track files it transcribes each and labels the lines (you by
 * your speaker name, the system track as the remote side); otherwise, or if that fails, the mixed
 * recording as before. An in-person meeting always uses the mixed recording: everyone in the room
 * is on the microphone, so a Me / Them split would label the whole room as you.
 */
async function transcribeMeetingAudio({ audioPath, settings, onProgress = () => {}, speakerName, inPerson = false, transcribe, transcribeSegments, detectLanguage = async () => null }) {
  const tracks = inPerson ? null : await existingTracks(audioPath);
  if (tracks) {
    try {
      // One language for both tracks, detected on the mixed recording (which has both sides'
      // speech), instead of each track guessing on its own: a quiet track could guess wrong.
      if (settings?.whisperModel) onProgress("Detecting the language…");
      const language = await detectLanguage(audioPath, settings).catch(() => null);
      const mine = await transcribeSegments(tracks.me, settings, onProgress, { language, label: "Transcribing your side…" });
      const theirs = await transcribeSegments(tracks.them, settings, onProgress, { language, label: "Transcribing their side…" });
      const text = mergeTrackTranscripts([
        { speaker: String(speakerName || settings.speakerName || "").trim() || "Me", segments: dropBleedSegments(mine.segments, theirs.segments) },
        { speaker: REMOTE_SPEAKER, segments: theirs.segments },
      ]);
      if (!text) throw new Error("Neither track had any speech.");
      return { text, provider: `${mine.provider}, separate tracks` };
    } catch (error) {
      console.warn("Per-track transcription failed; using the mixed recording:", error.message);
    }
  }
  return transcribe(audioPath, settings, onProgress);
}

function openStream(filePath) {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(filePath, { flags: "wx", mode: 0o600 });
    stream.once("open", () => resolve(stream));
    stream.once("error", reject);
  });
}

/**
 * Opens <stem>.me.webm and <stem>.them.webm for a recording: { me?, them? } → { path, stream }.
 * A track that can't be opened is left out with a warning; the mixed recording doesn't depend on it.
 */
async function openTrackStreams(audioPath) {
  const streams = {};
  for (const [track, filePath] of Object.entries(trackPaths(audioPath))) {
    try {
      streams[track] = { path: filePath, stream: await openStream(filePath) };
    } catch (error) {
      console.warn(`Couldn't open the ${track} track (${filePath}); recording the mixed file only:`, error.message);
    }
  }
  return streams;
}

async function writeTrackChunk(streams, track, chunk) {
  const stream = Object.hasOwn(streams || {}, track) ? streams[track].stream : null;
  if (!stream || stream.destroyed || stream.writableEnded) return false;
  await new Promise((resolve, reject) => {
    stream.write(Buffer.from(chunk), (error) => (error ? reject(error) : resolve()));
  });
  return true;
}

function endStream(stream) {
  if (stream.destroyed || stream.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("error", () => resolve());
    stream.end(resolve);
  });
}

// Finishes both track files; a track that got no audio is removed rather than left empty.
async function closeTrackStreams(streams) {
  for (const { path: filePath, stream } of Object.values(streams || {})) {
    await endStream(stream);
    if (!(await nonEmpty(filePath))) await fsp.rm(filePath, { force: true });
  }
}

// For a recording that never started: the track files go with it.
async function discardTrackStreams(streams) {
  for (const { path: filePath, stream } of Object.values(streams || {})) {
    stream.destroy();
    await new Promise((resolve) => (stream.closed ? resolve() : stream.once("close", resolve)));
    await fsp.rm(filePath, { force: true });
  }
}

module.exports = {
  REMOTE_SPEAKER,
  trackPaths,
  existingTracks,
  dropBleedSegments,
  tokenSimilarity,
  mergeTrackTranscripts,
  transcribeMeetingAudio,
  openTrackStreams,
  writeTrackChunk,
  closeTrackStreams,
  discardTrackStreams,
};
