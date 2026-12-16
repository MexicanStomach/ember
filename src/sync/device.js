// This device's sync id: made once and kept in userData, so the same machine always writes to the
// same devices/<id>/ folder.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function loadDevice(userDataDir) {
  const filePath = path.join(userDataDir, "sync-device.json");
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (ID.test(saved?.id)) return { id: saved.id, name: saved.name || os.hostname() };
  } catch {}
  const device = { id: crypto.randomUUID(), name: os.hostname() };
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(`${filePath}.tmp`, `${JSON.stringify(device, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${filePath}.tmp`, filePath);
  return device;
}

function loadDeviceId(userDataDir) {
  return loadDevice(userDataDir).id;
}

module.exports = { loadDevice, loadDeviceId };
