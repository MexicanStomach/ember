# Bos Recorder

A dictation-only Windows app built from Ember's parts. It has its own window, tray icon, settings and
installer (`Bos-Recorder-<version>-windows-x64-setup.exe`, from the `bos-recorder-windows-x64` CI
artifact), and none of Ember's meeting features, so far less runs in the background.

What it reuses from `src/`: the hotkey helper, dictation controller and pill, the edge button, local
speech models (shared with Ember, so nothing downloads twice), Light and AI cleanup, dictionary,
snippets, style rules, Wispr import, rewrite-by-voice, and dictation history.

- **First run** copies Ember's dictation settings and history into `%APPDATA%\Bos Recorder`. API keys
  aren't copied: each app encrypts its own.
- **Don't dictate with both.** If Ember is running with its shortcut on, Bos shows a warning on Home.
  Turn off "Dictate with a shortcut" in Ember; Ember keeps recording meetings.
- **Code:** `bos/main.js` (main process), `renderer/src/bos/` (window), `bos/electron-builder.json`.
  The window reuses Ember's settings sections; `BOS` in `renderer/src/settings/App.tsx` hides
  meeting-only options there.
- **Test runs:** `BOS_USER_DATA=<folder>` uses a throwaway profile; `BOS_SCREENSHOT=<file.png>` saves
  the window and quits; `BOS_PAGE=<page>` opens a page.

Next: meeting recording with video (Fathom-style), then Scratchpad.
