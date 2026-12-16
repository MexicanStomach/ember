// Where Google Drive for Desktop puts "My Drive" on this machine.
// Windows: a virtual drive (G: by default, any letter D–Z), or <home>\My Drive in mirror mode.
// macOS: ~/Library/CloudStorage/GoogleDrive-<account>/My Drive, one per signed-in account.

const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

// A disconnected network drive can take many seconds to fail a stat, so each one gets this long.
const STAT_TIMEOUT_MS = 1500;

async function isDirectory(candidate) {
  try {
    return (await fsp.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function readDir(directory) {
  try {
    return await fsp.readdir(directory);
  } catch {
    return [];
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => false), timeout]).finally(() => clearTimeout(timer));
}

/** Resolves to the candidate folders that exist, checked in parallel, each within timeoutMs. */
async function detectGoogleDriveRoots({
  platform = process.platform,
  home = os.homedir(),
  exists = isDirectory,
  listDir = readDir,
  timeoutMs = STAT_TIMEOUT_MS,
} = {}) {
  const candidates = [];
  if (platform === "win32") {
    for (let code = "D".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
      candidates.push(`${String.fromCharCode(code)}:\\My Drive`);
    }
    candidates.push(path.win32.join(home, "My Drive"));
  } else if (platform === "darwin") {
    const cloudStorage = path.join(home, "Library", "CloudStorage");
    for (const name of [...(await withTimeout(listDir(cloudStorage), timeoutMs) || [])].sort()) {
      if (name.startsWith("GoogleDrive-")) candidates.push(path.join(cloudStorage, name, "My Drive"));
    }
  }
  const found = await Promise.all(candidates.map((candidate) => withTimeout(exists(candidate), timeoutMs)));
  return candidates.filter((_candidate, index) => found[index] === true);
}

module.exports = { detectGoogleDriveRoots, STAT_TIMEOUT_MS };
