# Personal Windows Ember Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Windows Ember for one person, installed from the fork's CI. It provides reliable dictation, solid meeting capture with local transcription, and Google Drive folder sync shared with a MacBook.

**Architecture:** This is an Electron app (`src/` main process, `renderer/` React+Vite, `native/windows/Hotkey` .NET helper speaking JSON lines, `native/parakeet-worker` Rust ONNX worker). The work splits into three streams that touch different files, so they can run in parallel worktrees: A = dictation (helper + `src/hotkey.js`, `src/dictation*.js`); B = meetings (`recorder-engine.ts`, call detection, model defaults); C = sync and templates (new `src/sync/`, `src/note-templates.js`, the Settings UI). Each stream merges into `personal` through a PR, and CI must be green before merging.

**Tech Stack:** Node 22 `node --test`, Bun for the renderer tests, .NET 10 (helper), Rust (worker), Electron 37, electron-builder NSIS.

**Spec:** `docs/superpowers/specs/2026-12-16-personal-windows-ember-design.md`

## Global Constraints

- The base branch is `personal`. Open each stream's PR against `personal` on MexicanStomach/ember.
- Do not change macOS behaviour. Guard Windows-only code with `process.platform === "win32"`.
- Run `npm test` before every commit. It runs `node --test "test/**/*.test.js"` and then the renderer `bun test src/`, and both must pass.
- No new npm dependencies unless a task names one.
- UI follows `DESIGN.md` tokens: no cards or shadows, and sodium yellow only for live/primary actions. Copy is plain sentences.
- Don't touch Ember Drive (`src/windows-drive-*`, `src/drive.js`).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Elevated foreground window: the user expects to see "Copied — press Ctrl+V" and no silent failure. This is pinned in A2.
2. A modifier stuck after Win+L or UAC: the hotkey should still work after unlock. Pinned in A1.
3. Sync folder missing or Drive not running: settings show the error and local data stays untouched. Pinned in C2.
4. Two devices editing the same dictionary term offline: both converge to the newest edit and a deletion is not resurrected. Pinned in C1.
5. First meeting with no model installed: the user gets a clear prompt to download Parakeet and auto-record isn't silently disabled. Pinned in B3.

---

## Stream A — Dictation reliability

### Task A1: Hook robustness in the Windows helper

**Files:** Modify `native/windows/Hotkey/Program.cs`. Add `native/windows/Hotkey/OutputQueue.cs`.

- [ ] Rebuild the held-modifier set from `GetAsyncKeyState` on every hook event before matching the shortcut. Reset it on `WM_WTSSESSION_CHANGE` (unlock), registered with `WTSRegisterSessionNotification`.
- [ ] Hook-callback output goes through `OutputQueue.Enqueue(string json)`. A dedicated writer thread drains it to stdout, so the hook never blocks on stdout.
- [ ] Add a hook watchdog: every 5 s, check that the hook was installed and that the last callback after a key event is recent. If the hook is gone, reinstall it and emit `{"type":"hook-reinstalled"}`.
- [ ] Mark the helper's own `SendInput` with `dwExtraInfo = 0x454D4252` ("EMBR"). Skip only injected events carrying that tag, instead of all injected events, so PowerToys and AutoHotkey remaps keep working. Set the `wScan` scan codes on the Ctrl+V input.
- [ ] Verify: `dotnet build native/windows/Hotkey -c Release` succeeds, and the CI helper-protocol step stays green.

### Task A2: Elevation, focus and target-app classification

**Files:** Modify `native/windows/Hotkey/Program.cs` (Focus), `src/hotkey.js`, `src/dictation-style.js`. Test: `test/dictation.test.js`.

- [ ] The focus reply gains `elevated: boolean`, from the foreground process's `TokenElevation`, with `false` when it can't be read. It also gains `windowClass` and `topLevelHwnd`.
- [ ] Compare element ownership by top-level window instead of process id (fixes WebView2 and ApplicationFrameHost). Treat any `Chrome_WidgetWin_*` class as Chromium.
- [ ] `deliveryFor(focus)` in `src/hotkey.js` returns `"copy"` with reason `"elevated"` when `focus.elevated` is true. Add `WINDOWS_TERMINALS = ["windowsterminal","wezterm-gui","alacritty","conhost","cmd","powershell","pwsh","mintty","putty","kitty"]`. For these it returns `"paste"` with `pasteKeys: "shift+insert"` for mintty and putty and `"ctrl+v"` otherwise. The helper `paste` command accepts `{keys:"ctrl+v"|"shift+insert"}`.
- [ ] Tests: `deliveryFor({elevated:true,...})` → `{mode:"copy",reason:"elevated"}`. `deliveryFor({bundleId:"windowsterminal",editable:true})` → `mode:"paste"`. mintty → `pasteKeys:"shift+insert"`.
- [ ] The overlay or notification copy for an elevated target is exactly "Copied — this window is running as administrator, press Ctrl+V".

### Task A3: Delivery fallback and clipboard restore

**Files:** Modify `src/dictation.js`, `src/main.js` (clipboard snapshot helpers only). Test: `test/dictation.test.js`.

- [ ] When `paste` fails or is rejected, `deliver()` switches to copy mode and shows "Copied — press Ctrl+V". It never throws to the user. In that case it must not restore the old clipboard.
- [ ] Clipboard restore waits `restoreDelayMs = 1500` (instead of 600). It restores only if the clipboard still holds the dictated text. Electron's `clipboard.readText()` comparison is kept.
- [ ] If `writeText` didn't take (reading back gives different text), retry once after 50 ms. If that also fails, fall back to copy-mode messaging.
- [ ] Tests: a paste rejection gives copy mode with no restore call, and the restore timer is 1500.

### Task A4: Helper restart and warm model health

**Files:** Modify `src/hotkey.js`, `src/live-transcription.js`, `src/transcriber-service.js`, `src/main.js` (startup order only). Test: `test/dictation.test.js`.

- [ ] Restart backoff is 1, 2, 4, 8, then 30 s at most, reset after 60 s of uptime. After 5 failures in a row, `status.tap = false` and the tray/settings shows "Dictation hotkey unavailable — restart Ember". After a restart, re-send the `setDictating` state.
- [ ] Parakeet `transcribe` gets a timeout of `max(20s, audioSeconds*3)`. When it fires, kill the worker and reject with `"Transcription timed out"`.
- [ ] When the warm worker exits, restart it right away instead of on the next press. While it loads, the overlay shows "Loading speech model…".
- [ ] In `main.js`, start the hotkey helper before knowledge indexing and model detection, so the first presses after login register.

---

## Stream B — Meetings and local transcription

### Task B1: Capture robustness

**Files:** Modify `renderer/src/main-window/recorder-engine.ts`, `src/main.js` (recorder window options). Test: `renderer/src/main-window/recorder-engine.test.ts` (new, pure helpers only).

- [ ] The live mic path requests `echoCancellation: true`. The saved mixed recording keeps the raw mic.
- [ ] Add `navigator.mediaDevices.ondevicechange` and track `ended` handlers that reopen the mic stream, preferring the same `deviceId` and falling back to the default, without stopping the recording. Log `"mic reopened"`.
- [ ] Adaptive VAD: export `nextNoiseFloor(floor:number, rms:number): number` (EMA α=0.05, updated only when rms < floor*2) and `isSpeech(rms, floor) = rms >= max(0.004, floor*3)`. Replace the fixed 0.009. Hard cap 8 s with 0.3 s overlap.
- [ ] The recorder BrowserWindow gets `webPreferences.backgroundThrottling: false`.
- [ ] Bleed suppression: drop a mic segment when, at the same time, the system stream RMS is greater than the mic RMS × 1.5. Export it as `isBleed(micRms, sysRms)`.
- [ ] Tests: `nextNoiseFloor`, `isSpeech` and `isBleed` with fixed numbers.

### Task B2: Call detection for Teams, Meet and Zoom

**Files:** Modify `native/windows/Hotkey/AudioApps.cs`, `src/call-detection.js`. Test: `test/call-detection.test.js`.

- [ ] AudioApps resolves each session's process to its top-level parent for `msedgewebview2` and `ms-teams_modulehost` (walk the parent PID until it reaches `ms-teams`, `teams` or `zoom`), so new-Teams audio counts as `windows:ms-teams`.
- [ ] Tighten browser title regexes: Meet `/^Meet [-–] |Google Meet/`, Teams web `/Microsoft Teams/`, Zoom web `/Zoom Meeting|zoom\.us/`. Remove the bare `/Around/i` and `/Discord/i`.
- [ ] Tests: the new-Teams process maps to a Teams call, and the title "Around the house - YouTube" is not a call.

### Task B3: Windows model defaults and first-run

**Files:** Modify `src/model-manager.js`, `renderer/src/onboarding/App.tsx`, `src/main.js` (meeting start guard), `src/zoom-auto-recording.js`. Tests: `test/model-manager.test.js`, `test/zoom-auto-recording.test.js`.

- [ ] On win32, Parakeet v3 is marked Recommended and listed first in onboarding. Phonon's Windows description is "Slower on Windows (CPU)".
- [ ] When a call is detected with no live model installed: no throw, show a notification "Ember heard a call but no speech model is installed — open Ember to download Parakeet (≈ 650 MB)", and keep auto-record enabled for the next call.
- [ ] Capture starts before the model finishes loading. Segments queue, and the queue is capped at 120 segments (drop the oldest and log a warning).
- [ ] Tests: no model → notification callback called and auto-record still enabled. Queue cap → length stays at 120.

---

## Stream C — Google Drive sync and templates

### Task C1: Sync engine (pure)

**Files:** Create `src/sync/merge.js`, `src/sync/device.js`. Test: `test/sync-merge.test.js`.

**Produces:**
- `mergeRecords(perDevice: Array<{deviceId:string, records:Record<string,Rec>}>): Record<string,Rec>` where `Rec = {updatedAt:number, deleted?:boolean, ...}`. The newest `updatedAt` wins, and a tie goes to the larger `deviceId`. Tombstones are kept in the result.
- `pruneTombstones(records, now, maxAgeMs = 90*864e5)`.
- `dictionaryToRecords(entries:[{term,heardAs}], prev:Record, now)` and `recordsToDictionary(records)`. The key is `term.toLowerCase()`. An entry removed relative to `prev` becomes a tombstone.
- `loadDeviceId(userDataDir): string` reads or creates `sync-device.json` with `{id: crypto.randomUUID(), name: os.hostname()}`.

- [ ] Tests: last-writer-wins; tie broken by deviceId; a tombstone beats an older edit; an older tombstone loses to a newer edit; a dictionary round trip; removal produces a tombstone; pruning.

### Task C2: Sync folder service

**Files:** Create `src/sync/sync-service.js`, `src/sync/drive-folder.js`. Test: `test/sync-service.test.js` (temp dirs).

**Consumes:** C1. **Produces:**
- `detectGoogleDriveRoots(): string[]`. On win32 it scans drive letters D–Z for `X:\My Drive`. On darwin it scans `~/Library/CloudStorage/GoogleDrive-*/My Drive`.
- `class SyncService extends EventEmitter` with `constructor({root, userDataDir, deviceName, platform, appVersion, pollMs=45000})`, `start()`, `stop()`, `publish(kind:"dictionary"|"templates"|"library", records)` (debounced 2 s, temp+rename into `sync/devices/<id>/<kind>.json`), `readMerged(kind)`, and `status(): {state:"ok"|"error"|"off", message, lastSyncAt, devices:number}`. It emits `"changed"` with `kind` when a merged result differs from the last emitted one, and `"status"`.
- Layout as in the spec. `ensureLayout()` creates `Meetings/`, `Recordings/` and `sync/devices/<id>/`.

- [ ] Tests: two services on one temp root converge after `publish`; a missing root gives `status().state === "error"` with the message "Sync folder not found — is Google Drive running?" and nothing is written locally; Drive-style conflict copies (`dictionary (1).json`) are ignored.

### Task C3: Wire sync into the app

**Files:** Modify `src/main.js`, `src/settings-store.js`, `src/library.js`, `src/preload.js`, `renderer/src/types/bridge.d.ts`. Test: `test/settings-runtime.test.js`.

- [ ] New settings: `sync: {enabled:boolean, root:string|null, syncRecordings:boolean}`.
- [ ] On enable, set `notesDir = <root>/Ember/Meetings`. Move nothing automatically; show a "Copy existing notes into the sync folder" action that copies `.md`, `.webm` and `-shared/` without overwriting.
- [ ] Local dictionary saves call `publish("dictionary")`. Library metadata edits call `publish("library")`. On `"changed"`, apply the merged data to the in-memory settings, run `refreshDictionary()`, and call `libraryChanged()`.
- [ ] IPC: `sync:status`, `sync:detect-roots`, `sync:choose-root`, `sync:copy-existing`, and the `sync:status-changed` event.
- [ ] When `syncRecordings` is on, copy a finished screen recording to `Ember/Recordings/<id>/` along with a `meta.json` (title, createdAt, duration, device). Recordings from other devices are listed read-only in Recordings.

### Task C4: User note templates

**Files:** Modify `src/note-templates.js`, `src/summary.js` (template lookup), `src/settings-store.js`. Test: `test/note-templates.test.js`.

- [ ] `customTemplates: Record<id,{id,name,instructions,sections:string[],updatedAt,deleted?}>` is stored in settings and synced as kind `"templates"`.
- [ ] `allTemplates(custom)` returns the built-ins followed by the non-deleted custom templates. `templateById(id, custom)` falls back to `general`. A custom template builds its prompt the same way the built-ins do.
- [ ] Tests: a custom template is selectable; a deleted one is ignored; an unknown id falls back to general.

### Task C5: Sync and templates UI

**Files:** Create `renderer/src/settings/SyncSection.tsx`, `renderer/src/settings/TemplatesSection.tsx`. Modify `renderer/src/settings/App.tsx` (SECTIONS and SectionId only).

- [ ] The Sync section has:
  - the detected Drive folders as radio rows, plus "Choose another folder…"
  - an enable toggle
  - the status line ("Synced 12 s ago · 2 devices" / error in plain words)
  - "Copy existing notes"
  - a "Sync screen recordings" toggle
- [ ] Templates section: a list with a "New template" row. The editor has Name, "What should the notes focus on?" (textarea) and Sections (one per line). Built-ins are read-only with "Duplicate".
- [ ] Run impeccable then unslop on both sections before the PR. Fix whatever they flag that conflicts with DESIGN.md.

---

## Round 3 (after A–C merge)

- **D1:** Port `media-transcribe.js` plus the bulk import from `origin/mac` (commits 406270b, 234cb7c), Mac-only bits excluded.
- **D2:** Port the coaching switch (071f36c, 595b041, eb04350) and the Zoom-holds-audio fix (e53ab84). Port the transcript-based editor (6a13cc8) if the parakeet worker word timings build on Windows.
- **D3:** Add a CI job on `macos-latest` that builds an unsigned arm64 DMG from `personal` for the MacBook.
- **D4:** Write `docs/personal/real-pc-testing.md` after each round.

---

## Round 4 — remaining gaps

### E1: Per-app call audio (WASAPI process loopback)
- Helper subcommand `meeting-notes-hotkey.exe loopback-capture --pids <pid,...> --rate 48000` runs as its own process. It activates `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK` with `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` for each pid, mixes the results to mono float32, and writes framed binary PCM to stdout. Header: magic `EMLP`, then `uint32` sample count per frame. JSON status lines go to stderr.
- **Target pids:** the pids that own the call app's audio sessions, as reported by AudioApps, instead of only the root process. This avoids the known case where new-Teams capture comes back silent.
- **Fallback:** if the capture stays silent for 8 s while AudioApps reports the session's peak level above 0.01, switch to the existing Chromium default-device loopback and log `"process loopback silent; using default device"`. The same fallback applies when the OS build is below 20348 or activation fails.
- **Renderer:** the system `MediaStream` comes from `openSystemStream()`. When native PCM is available, IPC chunks feed an `AudioWorkletNode`, which feeds a `MediaStreamAudioDestinationNode`. Everything downstream (mix, VAD, recording) stays the same.
- **Verify on this PC:** a test script plays a WAV from a child process. Capturing that process's pid must give non-silent PCM, and capturing an unrelated pid must give silence.

### E2: Separate Me / Them tracks
- Alongside the mixed `<stem>.webm`, save `<stem>.me.webm` (raw mic) and `<stem>.them.webm` (system audio) in the notes folder. The library scan must not list them as meetings.
- Post-call transcription (the Whisper path and re-transcribe) runs on each track separately and labels the lines with the speaker name versus Remote/voice clusters, merged by timestamp. With no track files, it uses the old mixed path.
- Deleting a meeting removes all three files. Sync carries them as ordinary meeting files.

### E3: Other devices' screen recordings
- The Recordings page lists `Ember/Recordings/<id>/meta.json` entries from other devices as read-only rows, labelled "From <device name>". Open plays the synced file, with hydration on demand. Edit and delete are hidden. Importing one into the local library copies it.
