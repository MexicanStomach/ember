// CI smoke test: the packaged Bos Recorder starts, draws its Home page and quits, using a throwaway
// profile so nothing real is touched.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const exe = path.resolve(process.argv[2] || "dist-bos/win-unpacked/Bos Recorder.exe");
if (!fs.existsSync(exe)) throw new Error(`Missing ${exe}`);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bos-startup-"));
const shot = path.join(profile, "home.png");
const child = spawn(exe, [], {
  env: { ...process.env, BOS_USER_DATA: path.join(profile, "data"), BOS_SCREENSHOT: shot, BOS_SCREENSHOT_DELAY_MS: "4000" },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.on("data", (chunk) => (output += chunk));
child.stderr.on("data", (chunk) => (output += chunk));
const timer = setTimeout(() => {
  child.kill();
  console.error(output);
  console.error("Bos Recorder didn't draw its window within 60 s.");
  process.exit(1);
}, 60000);
child.on("exit", (code) => {
  clearTimeout(timer);
  const size = fs.existsSync(shot) ? fs.statSync(shot).size : 0;
  console.log(output.trim());
  if (!size) {
    console.error(`Bos Recorder exited (${code}) without drawing its window.`);
    process.exit(1);
  }
  fs.mkdirSync("dist-bos/evidence", { recursive: true });
  fs.copyFileSync(shot, "dist-bos/evidence/home.png");
  console.log(`BOS_STARTUP_PASSED (${size} bytes)`);
});
