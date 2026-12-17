// Real-hardware check of per-app call audio (WASAPI process loopback) on Windows.
// A PowerShell child plays a short, quiet 440 Hz tone; `loopback-capture` of that child's pid must
// hear it, and a capture of an unrelated idle PowerShell must stay silent while the tone plays.
// Usage: node scripts/test-windows-process-loopback.js [path to meeting-notes-hotkey.exe]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { LoopbackFrameParser, MINIMUM_BUILD, windowsBuild } = require("../src/process-loopback");

const helper = path.resolve(process.argv[2] || path.join(__dirname, "..", "native", "windows", "bin", "meeting-notes-hotkey.exe"));
const TARGET_RMS = 0.01;
const SILENT_RMS = 0.001;
const CAPTURE_SECONDS = 3.5;

function writeTone(file, { seconds = 1.5, rate = 48000, frequency = 440, amplitude = 0.15 } = {}) {
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index++) {
    // 20 ms fades keep the loop free of clicks.
    const fade = Math.min(1, index / (rate * 0.02), (samples - index) / (rate * 0.02));
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * index) / rate) * amplitude * fade * 32767), index * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

function powershell(script) {
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: "ignore" });
}

function capture(pid) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, ["loopback-capture", "--pids", String(pid), "--rate", "48000", "--seconds", String(CAPTURE_SECONDS)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const parser = new LoopbackFrameParser();
    let sum = 0;
    let count = 0;
    let peak = 0;
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      for (const frame of parser.push(chunk)) {
        for (const sample of frame) {
          sum += sample * sample;
          peak = Math.max(peak, Math.abs(sample));
        }
        count += frame.length;
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => {
      const status = stderr.trim().split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { line }; } });
      resolve({ pid, code, samples: count, seconds: count / 48000, rms: count ? Math.sqrt(sum / count) : 0, peak, status });
    });
  });
}

function audioApps() {
  return new Promise((resolve) => {
    execFile(helper, ["audio-apps"], { encoding: "utf8", windowsHide: true, timeout: 10000 }, (_error, stdout) => {
      try { resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop()).apps); } catch { resolve([]); }
    });
  });
}

// The player's session goes inactive between loops of the tone, so look a few times while it plays.
async function playerSession(pid) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const session = (await audioApps()).find((app) => app.pids?.includes(pid));
    if (session) return session;
    await sleep(600);
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (process.platform !== "win32") throw new Error("Process loopback is Windows-only.");
  const build = windowsBuild();
  if (build < MINIMUM_BUILD) throw new Error(`Windows build ${build} is older than ${MINIMUM_BUILD}; process loopback is unavailable.`);
  if (!fs.existsSync(helper)) throw new Error(`Helper not found: ${helper}. Build it with node scripts/build-windows-native.js x64.`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ember-loopback-"));
  const wav = path.join(directory, "tone.wav");
  writeTone(wav);
  const player = powershell(`$p = New-Object Media.SoundPlayer '${wav.replace(/'/g, "''")}'; $p.Load(); $end = (Get-Date).AddSeconds(${CAPTURE_SECONDS + 4}); while ((Get-Date) -lt $end) { $p.PlaySync() }`);
  const idle = powershell(`Start-Sleep -Seconds ${CAPTURE_SECONDS + 6}`);
  try {
    await sleep(1200); // PowerShell start-up and the first PlaySync
    const [target, unrelated, session] = await Promise.all([capture(player.pid), capture(idle.pid), playerSession(player.pid)]);
    console.log(JSON.stringify({ build, target, unrelated, playerSession: session || null }, null, 2));
    console.log(`Target pid ${player.pid}: RMS ${target.rms.toFixed(4)} (peak ${target.peak.toFixed(3)}, ${target.seconds.toFixed(2)} s)`);
    console.log(`Unrelated pid ${idle.pid}: RMS ${unrelated.rms.toFixed(6)} (peak ${unrelated.peak.toFixed(4)}, ${unrelated.seconds.toFixed(2)} s)`);
    const failures = [];
    if (target.code !== 0) failures.push(`target capture exited with ${target.code}`);
    if (unrelated.code !== 0) failures.push(`unrelated capture exited with ${unrelated.code}`);
    if (target.seconds < CAPTURE_SECONDS * 0.6) failures.push(`target capture returned only ${target.seconds.toFixed(2)} s of audio`);
    if (unrelated.seconds < CAPTURE_SECONDS * 0.6) failures.push(`unrelated capture returned only ${unrelated.seconds.toFixed(2)} s of audio`);
    if (target.rms <= TARGET_RMS) failures.push(`target RMS ${target.rms} is not above ${TARGET_RMS}`);
    if (unrelated.rms >= SILENT_RMS) failures.push(`unrelated RMS ${unrelated.rms} is not below ${SILENT_RMS}`);
    if (!session) failures.push("AudioApps did not report the player's pid as a speaker-session owner");
    if (failures.length) throw new Error(failures.join("; "));
    console.log("Process loopback verified: the target's audio was captured and the unrelated process was silent.");
  } finally {
    for (const child of [player, idle]) if (child.exitCode === null) child.kill();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
