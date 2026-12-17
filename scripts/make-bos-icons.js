// Draws Bos Recorder's icons: a sodium-yellow dot (the "live" colour) on a charcoal tile, and the dot
// alone for the tray. Run with: node scripts/make-bos-icons.js
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas } = require("@napi-rs/canvas");

function appIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  const r = size * 0.22;
  ctx.fillStyle = "#1c1c1c";
  ctx.beginPath();
  ctx.roundRect(0, 0, size, size, r);
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.10)";
  ctx.lineWidth = Math.max(1, size / 128);
  ctx.beginPath();
  ctx.roundRect(ctx.lineWidth / 2, ctx.lineWidth / 2, size - ctx.lineWidth, size - ctx.lineWidth, r);
  ctx.stroke();
  // Outer ring and dot: a recording light.
  ctx.strokeStyle = "rgba(255,169,77,0.35)";
  ctx.lineWidth = size * 0.035;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.27, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "#ffa94d";
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.17, 0, Math.PI * 2);
  ctx.fill();
  return canvas.toBuffer("image/png");
}

function trayIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.strokeStyle = "rgba(255,169,77,0.55)";
  ctx.lineWidth = size * 0.09;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.4, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "#ffa94d";
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.24, 0, Math.PI * 2);
  ctx.fill();
  return canvas.toBuffer("image/png");
}

const out = path.join(__dirname, "..", "bos");
fs.writeFileSync(path.join(out, "icon.png"), appIcon(512));
fs.writeFileSync(path.join(out, "tray.png"), trayIcon(16));
fs.writeFileSync(path.join(out, "tray@2x.png"), trayIcon(32));
console.log("wrote bos/icon.png, bos/tray.png, bos/tray@2x.png");
