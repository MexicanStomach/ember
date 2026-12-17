const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dock", {
  onState: (handler) => ipcRenderer.on("dock:state", (_event, state) => handler(state)),
  onZones: (handler) => ipcRenderer.on("zones:state", (_event, state) => handler(state)),
  setInteractive: (interactive) => ipcRenderer.send("dock:interactive", Boolean(interactive)),
  action: (name) => ipcRenderer.send("dock:action", name),
  dragStart: () => ipcRenderer.send("dock:drag-start"),
  dragEnd: () => ipcRenderer.send("dock:drag-end"),
});
