// A small always-on button docked to the left, right or bottom edge of a screen. It rests as a thin
// handle, opens into Dictate / Record / Notes on hover, and can be dragged to another edge, where it
// snaps into place. It never takes focus, so dictating from it types into the app you were in.

const path = require("node:path");
const { BrowserWindow, ipcMain, screen } = require("electron");

const EDGES = ["left", "right", "bottom"];
// The window is a fixed transparent box; only the handle and the open toolbar take the mouse.
const SIZE = { vertical: { width: 230, height: 176 }, bottom: { width: 300, height: 120 } };
const DRAG_TICK_MS = 16;
const DRAG_TIMEOUT_MS = 15000;

function normalizeEdge(edge) {
  return EDGES.includes(edge) ? edge : "right";
}

/** Where the dock window sits on a display's work area for an edge. */
function dockBounds(edge, workArea) {
  const size = edge === "bottom" ? SIZE.bottom : SIZE.vertical;
  const { x, y, width, height } = workArea;
  if (edge === "bottom") {
    return { x: Math.round(x + (width - size.width) / 2), y: Math.round(y + height - size.height), ...size };
  }
  return {
    x: Math.round(edge === "left" ? x : x + width - size.width),
    y: Math.round(y + (height - size.height) / 2),
    ...size,
  };
}

/** The three places the dock can snap to, as points on the display. */
function snapZones(workArea) {
  const { x, y, width, height } = workArea;
  return {
    left: { x: x + 28, y: y + height / 2 },
    right: { x: x + width - 28, y: y + height / 2 },
    bottom: { x: x + width / 2, y: y + height - 28 },
  };
}

function nearestEdge(point, workArea) {
  let best = "right";
  let bestDistance = Infinity;
  for (const [edge, zone] of Object.entries(snapZones(workArea))) {
    const distance = Math.hypot(point.x - zone.x, point.y - zone.y);
    if (distance < bestDistance) {
      best = edge;
      bestDistance = distance;
    }
  }
  return best;
}

const windowOptions = (preload) => ({
  show: false,
  frame: false,
  transparent: true,
  resizable: false,
  movable: false,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  focusable: false,
  skipTaskbar: true,
  hasShadow: false,
  alwaysOnTop: true,
  type: process.platform === "darwin" ? "panel" : "toolbar",
  webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true },
});

class DictationDock {
  /**
   * @param {object} options
   * @param {() => object} options.getSettings
   * @param {(update: object) => Promise<void>} options.savePlacement saves { dictationDockEdge, dictationDockDisplay }
   * @param {(action: "dictate" | "record" | "notes") => void} options.onAction
   */
  constructor({ getSettings, savePlacement, onAction }) {
    this.getSettings = getSettings;
    this.savePlacement = savePlacement;
    this.onAction = onAction;
    this.window = null;
    this.zones = null;
    this.state = { dictation: "idle", recording: false, hotkey: "" };
    this.drag = null;

    const fromDock = (event) => this.window && !this.window.isDestroyed() && event.sender === this.window.webContents;
    ipcMain.on("dock:interactive", (event, interactive) => {
      if (!fromDock(event) || this.drag) return;
      this.window.setIgnoreMouseEvents(!interactive, { forward: true });
    });
    ipcMain.on("dock:action", (event, action) => {
      if (fromDock(event) && ["dictate", "record", "notes"].includes(action)) this.onAction(action);
    });
    ipcMain.on("dock:drag-start", (event) => fromDock(event) && this.#startDrag());
    ipcMain.on("dock:drag-end", (event) => fromDock(event) && void this.#endDrag());
    screen.on("display-metrics-changed", () => this.#place());
    screen.on("display-removed", () => this.#place());
  }

  edge() {
    return normalizeEdge(this.getSettings()?.dictationDockEdge);
  }

  #display() {
    const id = this.getSettings()?.dictationDockDisplay;
    return screen.getAllDisplays().find((display) => String(display.id) === String(id)) || screen.getPrimaryDisplay();
  }

  /** The edge the dock is on now, which is also how much room the dictation pill should leave. */
  bottomInset(display) {
    if (!this.window || this.window.isDestroyed() || !this.window.isVisible() || this.edge() !== "bottom") return 0;
    return !display || display.id === this.#display().id ? 64 : 0;
  }

  update() {
    const enabled = this.getSettings()?.dictationDock !== false;
    if (!enabled) {
      if (this.window && !this.window.isDestroyed()) this.window.hide();
      return;
    }
    this.#ensureWindow();
    this.#place();
    this.window.showInactive();
  }

  setState(partial) {
    this.state = { ...this.state, ...partial };
    this.#send();
  }

  #send() {
    if (!this.window || this.window.isDestroyed()) return;
    this.window.webContents.send("dock:state", { ...this.state, edge: this.drag ? "drag" : this.edge() });
  }

  #ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    this.window = new BrowserWindow(windowOptions(path.join(__dirname, "dock-preload.js")));
    this.window.setAlwaysOnTop(true, "screen-saver");
    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    this.window.setIgnoreMouseEvents(true, { forward: true });
    this.window.webContents.on("did-finish-load", () => this.#send());
    this.window.on("closed", () => {
      this.window = null;
    });
    void this.window.loadFile(path.join(__dirname, "..", "renderer", "dist", "dock.html"));
  }

  #place() {
    if (!this.window || this.window.isDestroyed() || this.drag) return;
    this.window.setBounds(dockBounds(this.edge(), this.#display().workArea));
    this.#send();
  }

  #startDrag() {
    if (this.drag) return;
    this.window.setIgnoreMouseEvents(false);
    const size = SIZE.vertical;
    this.drag = { edge: this.edge(), display: this.#display(), started: Date.now() };
    this.#send();
    this.#ensureZones();
    const tick = () => {
      if (!this.drag) return;
      if (Date.now() - this.drag.started > DRAG_TIMEOUT_MS) {
        void this.#endDrag();
        return;
      }
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      this.window.setBounds({ x: Math.round(point.x - size.width / 2), y: Math.round(point.y - size.height / 2), ...size });
      const edge = nearestEdge(point, display.workArea);
      if (display.id !== this.drag.display.id || edge !== this.drag.edge || !this.zones.isVisible()) {
        this.drag.display = display;
        this.drag.edge = edge;
        this.zones.setBounds(display.workArea);
        this.zones.webContents.send("zones:state", { active: edge });
        this.zones.showInactive();
        this.window.moveTop();
      }
      this.drag.timer = setTimeout(tick, DRAG_TICK_MS);
    };
    tick();
  }

  async #endDrag() {
    const drag = this.drag;
    if (!drag) return;
    clearTimeout(drag.timer);
    this.drag = null;
    this.zones?.hide();
    this.window?.setIgnoreMouseEvents(true, { forward: true });
    try {
      await this.savePlacement({ dictationDockEdge: drag.edge, dictationDockDisplay: String(drag.display.id) });
    } catch (error) {
      console.warn("[dock] couldn't save where it was moved:", error.message);
    }
    if (this.window && !this.window.isDestroyed()) {
      this.window.setBounds(dockBounds(drag.edge, drag.display.workArea));
      this.#send();
    }
  }

  #ensureZones() {
    if (this.zones && !this.zones.isDestroyed()) return;
    this.zones = new BrowserWindow(windowOptions(path.join(__dirname, "dock-preload.js")));
    this.zones.setAlwaysOnTop(true, "screen-saver");
    this.zones.setIgnoreMouseEvents(true);
    this.zones.on("closed", () => {
      this.zones = null;
    });
    void this.zones.loadFile(path.join(__dirname, "..", "renderer", "dist", "dock.html"), { query: { zones: "1" } });
  }
}

module.exports = { DictationDock, dockBounds, nearestEdge, normalizeEdge, snapZones };
