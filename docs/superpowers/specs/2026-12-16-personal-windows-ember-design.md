# Personal Windows Ember: design

Personal fork (MexicanStomach/ember, branch `personal`, based on `codex/windows-port`).
For one person, on one Windows PC and one MacBook. No code signing, no public release.

## Goals, in priority order

1. **Installer.** GitHub Actions on the fork builds an NSIS installer and a portable zip. Both start on a real Windows 11 PC.
2. **Dictation.** Holding the hotkey and speaking puts text into whatever app has focus: browsers, Electron apps, Office, terminals and elevated windows where Windows allows it. If text can't be typed in, it falls back to the clipboard and says so.
3. **Meetings.** Zoom, Google Meet in a browser, and Teams (new client `ms-teams.exe` and classic) are detected. The microphone and the system audio are captured as separate tracks so the transcript can tell "Me" from "Them".
4. **Local transcription.** Real meetings of an hour or more transcribe on the PC's own CPU or GPU. The model downloads on first run, with visible progress.
5. **Google Drive sync** through the Google Drive for Desktop folder. No OAuth and no API keys.
6. **Newer features from `main`/`mac`** that aren't Mac-only.

## Google Drive sync

### Why the Drive for Desktop folder and not the Drive API

The PC already has Google Drive for Desktop, and it shows up as `G:\My Drive`. On the Mac the same folder is at `~/Library/CloudStorage/GoogleDrive-<account>/My Drive`. Syncing through that folder has several advantages over the API:

- Recordings of several GB upload and download without Ember doing anything.
- It works offline and catches up later.
- Ember stores no Google credentials.

The trade-offs:

- Drive for Desktop must be installed on both machines.
- Change notifications on the Windows virtual drive aren't reliable, so Ember also polls.

Ember Drive (the R2/Cloud Files stack) is not used.

### Folder layout (`<Drive>/Ember/`)

```
Ember/
  Meetings/                 notes folder (settings.notesDir points here)
    <stem>.md  <stem>.webm  <stem>-shared/
  Recordings/<id>/          screen recordings, copied when finished (optional)
    recording.mp4 … meta.json
  sync/
    devices/<deviceId>/
      device.json           { id, name, platform, appVersion, lastSeen }
      dictionary.json       { version:1, entries: { <key>: {term, heardAs[], updatedAt, deleted?} } }
      templates.json        { version:1, templates: { <id>: {id, name, instructions, sections[], updatedAt, deleted?} } }
      library.json          { version:1, folders:{<id>:{name,updatedAt,deleted?}}, meetings:{<stem>:{title?,folderId?,tags?,updatedAt}} }
```

### Rule: each device writes only its own files

Two machines never write the same file at the same time, so Drive never makes "(1)" conflict copies of the state. Every device reads every `devices/*` folder and merges them:

- **Merge rule:** for each key, the record with the newest `updatedAt` wins. A tie goes to the larger `deviceId`, so the result is the same everywhere.
- **Deletions:** a deletion is a record with `deleted: true` (a tombstone). Tombstones are kept for 90 days.
- **Dictionary key:** the term in lower case.
- **Meeting files:** these are written once by the device that recorded them. Ember adds a short device suffix to new stems only if a file with the same stem already exists. Edits to a note from two machines at once are rare, and Drive's own conflict copy covers them.

### When sync runs

- **Writes:** after a local change, the device's file is written to a temp file and renamed into place, debounced by 2 s.
- **Reads:** a `fs.watch` on `sync/` and `Meetings/`, plus polling every 45 s, plus when the window gains focus. A changed modification time leads to a re-merge. Ember then applies the merged dictionary and templates to the settings in memory and calls `libraryChanged()`.
- **Status:** "Synced 12 s ago · 2 devices", or a plain-language error such as "Drive folder not found — is Google Drive running?".

### What is not synced

Hotkeys, audio devices, encrypted API keys and model choices stay on each machine.

### Mac side

The sync code is plain cross-platform JavaScript. CI also builds an unsigned arm64 DMG from `personal` for the MacBook.

The upstream Mac app can still share meeting notes on its own: point its notes folder at `Ember/Meetings`. Dictionary and template sync need this fork's build on the Mac.

## Note templates

The five built-in templates stay as they are, read-only. The user can add their own:

- a name
- instructions for the notes AI
- the sections the notes should contain

Templates are edited in Settings and synced as above. A user template can be selected wherever a built-in one can.

## Design

The UI follows the existing `DESIGN.md`:

- charcoal ground and bone ink
- sodium yellow only for live or primary actions
- tonal steps instead of cards or shadows

New UI is limited to a Sync section in Settings, a template editor and status lines. Each is reviewed with impeccable, taste and unslop.

## Real-PC testing

Each round ends with a checklist in `docs/personal/real-pc-testing.md` of what CI can't prove: physical microphones, real calls, elevated apps, the Drive round trip between both machines.
