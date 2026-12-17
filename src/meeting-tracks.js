// A meeting's separate Me / Them tracks: <stem>.me.webm (raw microphone) and <stem>.them.webm
// (system audio), saved beside the mixed <stem>.webm. After a call each is transcribed on its own,
// so every line is known to be you or the other side, then merged by time.

const fsp = require("node:fs/promises");

const TRACK_SUFFIXES = [".me.webm", ".them.webm"];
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
 * recording as before.
 */
async function transcribeMeetingAudio({ audioPath, settings, onProgress = () => {}, speakerName, transcribe, transcribeSegments }) {
  const tracks = await existingTracks(audioPath);
  if (tracks) {
    try {
      onProgress("Transcribing your track…");
      const mine = await transcribeSegments(tracks.me, settings, onProgress);
      onProgress("Transcribing the other side's track…");
      const theirs = await transcribeSegments(tracks.them, settings, onProgress);
      const text = mergeTrackTranscripts([
        { speaker: String(speakerName || settings.speakerName || "").trim() || "Me", segments: mine.segments },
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

module.exports = { TRACK_SUFFIXES, REMOTE_SPEAKER, trackPaths, existingTracks, mergeTrackTranscripts, transcribeMeetingAudio };
