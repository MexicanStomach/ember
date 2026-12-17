// File copies into the sync folder: existing notes (on request) and finished screen recordings.
// Neither ever overwrites something already there.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const STEM = /^\d{4}-\d{2}-\d{2}-\d{4}(?:-\d+)?$/;
const RECORDING_ID = /^\d{8}-\d{6}(-\d+)?$/;

function meetingFile(name, isDirectory) {
  if (isDirectory) return name.endsWith("-shared") && STEM.test(name.slice(0, -7));
  // <stem>.me.webm / <stem>.them.webm: the meeting's separate microphone and system tracks.
  const track = /^(.*)\.(?:me|them)\.webm$/.exec(name);
  if (track) return STEM.test(track[1]);
  const extension = path.extname(name);
  return [".md", ".webm"].includes(extension) && STEM.test(path.basename(name, extension));
}

// Files written (or created, which writes them) this long before `since` still count, for coarse
// file system timestamps.
const SINCE_MARGIN_MS = 2000;

/**
 * Copies meeting notes, audio and -shared/ folders from one notes folder to another. With
 * `since` (ms), only the ones created or changed from then on. `copiedNames` collects what was copied.
 */
async function copyExistingNotes(fromDir, toDir, { since = null, copiedNames = null } = {}) {
  const result = { copied: 0, skipped: 0 };
  if (!fromDir || !toDir || path.resolve(fromDir) === path.resolve(toDir)) return result;
  let entries;
  try {
    entries = await fsp.readdir(fromDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  await fsp.mkdir(toDir, { recursive: true });
  for (const entry of entries) {
    if (!meetingFile(entry.name, entry.isDirectory())) continue;
    const source = path.join(fromDir, entry.name);
    if (since != null) {
      const stat = await fsp.stat(source).catch(() => null);
      if (!stat || stat.mtimeMs < since - SINCE_MARGIN_MS) continue;
    }
    const target = path.join(toDir, entry.name);
    if (fs.existsSync(target)) {
      result.skipped += 1;
      continue;
    }
    if (entry.isDirectory()) await fsp.cp(source, target, { recursive: true, errorOnExist: true, force: false });
    else await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    result.copied += 1;
    copiedNames?.push(entry.name);
  }
  return result;
}

/**
 * Copies a finished screen recording to <recordingsDir>/<id>/ as recording.mp4 (+ recording.jpg)
 * with a meta.json. Written into a temporary folder first, so Drive never uploads half of one.
 */
async function copyRecordingOut({ id, video, thumb = null, meta, recordingsDir }) {
  if (!RECORDING_ID.test(String(id))) throw new Error("Unknown recording.");
  const target = path.join(recordingsDir, id);
  if (fs.existsSync(path.join(target, "meta.json"))) return target;
  const temporary = path.join(recordingsDir, `.${id}.partial`);
  await fsp.rm(temporary, { recursive: true, force: true });
  await fsp.mkdir(temporary, { recursive: true });
  await fsp.copyFile(video, path.join(temporary, "recording.mp4"));
  if (thumb && fs.existsSync(thumb)) await fsp.copyFile(thumb, path.join(temporary, "recording.jpg"));
  await fsp.writeFile(path.join(temporary, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  await fsp.rm(target, { recursive: true, force: true });
  await fsp.rename(temporary, target);
  return target;
}

module.exports = { copyExistingNotes, copyRecordingOut };
