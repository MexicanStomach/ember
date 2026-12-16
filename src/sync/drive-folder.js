// Where Google Drive for Desktop puts "My Drive" on this machine.
// Windows: a virtual drive (G: by default, any letter D–Z), or <home>\My Drive in mirror mode.
// macOS: ~/Library/CloudStorage/GoogleDrive-<account>/My Drive, one per signed-in account.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function readDir(directory) {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

function detectGoogleDriveRoots({ platform = process.platform, home = os.homedir(), exists = isDirectory, listDir = readDir } = {}) {
  const candidates = [];
  if (platform === "win32") {
    for (let code = "D".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
      candidates.push(`${String.fromCharCode(code)}:\\My Drive`);
    }
    candidates.push(path.win32.join(home, "My Drive"));
  } else if (platform === "darwin") {
    const cloudStorage = path.join(home, "Library", "CloudStorage");
    for (const name of listDir(cloudStorage).sort()) {
      if (name.startsWith("GoogleDrive-")) candidates.push(path.join(cloudStorage, name, "My Drive"));
    }
  }
  return candidates.filter((candidate) => exists(candidate));
}

module.exports = { detectGoogleDriveRoots };
