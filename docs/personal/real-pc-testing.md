# Personal Ember: install and real-PC testing

The fork `MexicanStomach/ember` has an integration branch, `personal`. Every push to it builds Windows packages in GitHub Actions: workflow **Windows native helpers**, artifact **ember-windows-installers-x64**.

## Install on Windows

1. Open the latest green **Windows native helpers** run on `personal` and download the **ember-windows-installers-x64** artifact. From a terminal: `gh run download <run-id> -R MexicanStomach/ember -n ember-windows-installers-x64`.
2. Run `Ember-<version>-windows-x64-setup.exe`. The installer is unsigned, so SmartScreen will warn: choose **More info → Run anyway**. It installs for your user only, not machine-wide.
3. If you'd rather not install, the portable `Ember-<version>-x64.zip` works too: unzip it and run `Ember.exe`.
4. In onboarding, pick **Parakeet v3** (marked Recommended on Windows). The download is about 650 MB.

## Install on the MacBook

1. Open the latest green **Mac personal build** run and download the **ember-mac-personal-arm64** artifact.
2. Open the DMG and drag Ember to Applications. Then run `xattr -cr /Applications/Ember.app`, or right-click the app and choose **Open**.
3. This build is ad-hoc signed, so macOS may ask again for microphone and screen permission after each new build.
4. Ember Drive isn't included. It needs Lucas's Developer ID and an FSKit profile.

## Set up Google Drive sync, on both machines

1. Install Google Drive for Desktop and sign in with the same Google account on both machines.
2. In Ember, open **Settings → Sync**. Pick the detected `My Drive` (`G:\My Drive` on Windows, `~/Library/CloudStorage/GoogleDrive-…/My Drive` on Mac) and turn sync on.
3. Ember creates `My Drive/Ember/` with these folders:
   - `Meetings/` becomes your notes folder.
   - `Recordings/` gets screen recordings, if **Sync screen recordings** is on.
   - `sync/devices/<id>/` holds each machine's dictionary, templates and library state. Each machine writes only its own folder.
4. Press **Copy existing notes** once on the machine that already has your notes.
5. In Google Drive's preferences, **Mirror** mode keeps every file on disk. **Stream** mode also works, but a recording downloads the first time you open it.

## Round 1 (2026-12-16): what CI proved and what still needs the real PC

CI ran on Windows Server runners with generated devices. It proved:

- the build
- the unit tests
- the packaged app starting and relaunching
- installer replacement
- recording, export, and Parakeet, Phonon and Whisper inference on sample audio
- helper protocol, focus, paste and password protection in an Electron text field

On this PC (Windows 11) the portable build launched to onboarding with the hotkey helper running.

### Dictation (PRs #2, #4)

- [ ] Hold Right Ctrl and speak into each of these. The text should land in all of them:
  - Notepad
  - Chrome or Edge text fields
  - Slack, Notion and Obsidian (Electron apps)
  - Word and Outlook
  - new Outlook and Teams (WebView2)
  - a Store/UWP app
- [ ] Windows Terminal and PowerShell paste. mintty or PuTTY should paste with Shift+Insert.
- [ ] Focus an admin window (an elevated terminal or Task Manager) and dictate. You should see "Copied — this window is running as administrator, press Ctrl+V", with nothing lost and no silent failure.
- [ ] Hold the hotkey and press Win+L, then unlock. The hotkey should still work. Do the same with a UAC prompt in the middle of a press.
- [ ] Do two dictations within a second of each other. Your original clipboard should come back afterwards.
- [ ] Copy an image, then dictate. The image should still be on the clipboard 1.5 s later.
- [ ] Dictate into Word over Remote Desktop.
- [ ] Remap a key onto the hotkey with AutoHotkey or PowerToys. The remap should trigger dictation.
- [ ] Kill `meeting-notes-hotkey.exe` in Task Manager. It should come back within a few seconds. After five quick kills, the tray should say "Dictation hotkey unavailable".
- [ ] Kill the Parakeet worker during a dictation. The next dictation should still work.
- [ ] Restart the PC. The first dictations after login should work once the model is warm.
- [ ] Hold the hotkey inside a full-screen game. The game should stay full-screen.

### Meetings and transcription (PRs #1, #4)

- [ ] Zoom desktop call. It should auto-record, and the transcript should show both sides labelled as you and them.
- [ ] Teams call in new Teams (`ms-teams.exe`). It should be detected through its WebView2 helper processes.
- [ ] Google Meet in Chrome and in Edge.
- [ ] A YouTube video whose title contains "Around…" with the mic on. It should not count as a call.
- [ ] A call on laptop speakers, with no headset. Check that the other side isn't transcribed a second time as you.
- [ ] A headset call where you talk over the other person. Your words should still be in the transcript.
- [ ] Turn a Bluetooth headset off and on mid-call, or switch the default mic. The recording should continue and the log should say "mic reopened".
- [ ] Check that the saved recording isn't echo-cancelled. The log warns if Chromium forced it.
- [ ] Join a call with no model installed. You should get the "no speech model is installed" notification, and auto-record should still work on the next call.
- [ ] A meeting of an hour or more with the window minimised. The live transcript should keep up, and stopping shouldn't hang.

### Sync (PRs #3, #5)

- [ ] Windows → Mac: add a dictionary term on the PC. It should appear on the Mac within about a minute.
- [ ] Mac → Windows: add a note template on the Mac. It should be selectable on the PC.
- [ ] Delete a term on one machine while the other is offline, then bring that one back online. The term should stay deleted.
- [ ] Turn on sync on the second machine for the first time. Neither machine should lose terms, and heardAs variants should be combined.
- [ ] Quit Google Drive and record a call. Ember should fall back to the local notes folder. Start Drive again. You should see "Copied 1 notes recorded while Google Drive was offline".
- [ ] Start Ember with G: missing. Startup should succeed and Settings should show "Sync folder not found. Is Google Drive running?".
- [ ] A recording of several GB with Sync screen recordings on. It should copy out and upload.
- [ ] Turn sync off. Your old notes folder should come back.

### Ported features (PRs #7, #8)

- [ ] Live call coaching chip over full-screen Zoom or Teams. The Coaching off button should work. The AI suggestions need an OpenRouter key or an on-device model; delivery cues work without one.
- [ ] Practice call. The AI's replies should be spoken by the Windows voice.
- [ ] Editor: edit a screen recording by its transcript, remove ums and pauses, and check the waveform.
- [ ] Transcribe a video file with word timings, then do a bulk import of several videos.
- [ ] Zoom keeps the audio device busy after a call. The recording should continue.

## Round 4 (2026-12-17): per-app call audio, separate tracks, other devices' recordings

CI and this PC proved:

- Process loopback captures only the target app's audio. A tone from a child process measured RMS 0.073; an unrelated process measured exactly 0.
- The per-track Whisper path labels and orders lines (you, then Remote speaker), tested on synthetic clips.
- The path guards for remote recordings reject traversal and junctions that point outside the sync folder.

Still to check on real calls:

- [ ] Zoom call: the log shows process loopback targeting Zoom. Play music on the PC during the call; it should not end up in the recording.
- [ ] New Teams call: if Teams' audio comes back silent, the log shows "process loopback silent; using default device" within about 8 s and the recording continues.
- [ ] Meet in Chrome: the browser's audio is captured. Other Chrome tabs playing sound will be captured too.
- [ ] The other person stays silent for 20 s or more: there should be no fallback.
- [ ] After a call, `<stem>.me.webm` and `<stem>.them.webm` sit next to the meeting. The post-call transcript labels you and them, without your lines duplicated when using speakers.
- [ ] In-person meeting: no track files are created, and the transcript is unlabelled as before.
- [ ] Mac meeting from the Mac build: track files are created and the transcript is labelled.
- [ ] Recordings page on the second machine: "From other devices" lists the first machine's synced recordings. Play works, and Add to this device copies the recording.

## Round 5 (2026-12-17): dictation that writes like Wispr Flow

The Light cleanup's rules were measured against a year of real dictations, comparing each raw
transcript with Wispr Flow's polished version, and a rule was kept only where it matched most of
the time. The dictations stay on the PC; they're not in this repo.

What the rules do:

- Remove fillers and verbal habits: um and uh, "you know" and "I mean" between commas, and "So" or "Like" opening a sentence.
- Collapse repeated words.
- Write "gonna" as "going to".
- Write numbers from 4 up as digits, money as $1,500, percentages as 95% and times as 8:15 am.
- Add a comma after "Also", "Okay" and similar openers, and before "but".
- Join a short sentence to the "But …" sentence after it.
- Fix Parakeet's `<unk>` (Q&A).

On 298 of those recordings run through Ember's Parakeet, the difference from Wispr Flow's final text:

| Cleanup | Words and punctuation that differ |
| --- | --- |
| None | 23.9% |
| Light, before this round | 21.0% |
| Light, now | 18.5% |
| AI with the on-device Gemma 4 E2B (60 samples) | 16.3% |

What's left is mostly commas and grammar, which only the AI mode can fix. The on-device model takes
about 1.3 s for a short dictation and 4 to 6 s for a long one, so its timeout now grows with length,
from 4 s up to 12 s.

To measure the rules yourself:
`node scripts/eval-dictation-cleanup.js pairs.jsonl` (one JSON object per line with `asrText` and
`formattedText`). It prints how much each rule helps and hurts.

Settings → Dictionary → Import from Wispr Flow copies Wispr Flow's dictionary, its snippets and the
names it kept capitalising (GitHub, MacBook). It reads Wispr Flow's database on the same computer, on
Windows or the Mac.

Still to check on the real PC:

- [ ] Settings → Dictionary → Import from Wispr Flow adds your words and snippets. Pressing it again says you already have everything.
- [ ] Settings → Dictation → Clean up set to AI: a long dictation still pastes, in a few seconds, with commas.
- [ ] A dictation in VS Code or a terminal keeps its lowercase, and its numbers stay as spoken.

## Known limits

- **Typing into elevated (admin) windows.** Ember copies the text and asks you to press Ctrl+V. Windows blocks synthetic input from a normal app into elevated windows (UIPI), and the only workarounds are:
  - a `uiAccess` build signed by a certificate your PC trusts as a root;
  - an always-elevated helper.

  Both would let any program on your account type into admin windows, which is a privilege-escalation hole. That's why neither is shipped.
- **Browser meetings capture the whole browser's audio,** because Chrome and Edge play every tab from one audio process.
- **A call that starts after recording has begun** stays on the default device for that meeting.
- **Cohere Transcribe 2 (MLX) is Mac-only** and isn't in this build.

## Round 6: Ember button, raw history, call echo

- **Ember button.** A thin handle sits on the right edge of the main screen after launch. Point at it: Dictate, Record and Notes open; the Dictate hint shows the shortcut. Click Dictate, speak, click again: the text is typed into the app you were in (the button never takes focus). Drag the handle: dashed outlines appear at left, right and bottom, the nearest one solid; drop and it snaps there and stays there after a restart. Docked at the bottom, the dictation pill sits above it. Settings → Dictation → "Show the Ember button on screen" hides it.
- **What was heard.** In Dictation history, an entry that cleanup changed has a "What was heard" line with the raw transcript.
- **Call echo.** On a Meet or Zoom call through laptop speakers, stay silent while the other person talks for a minute. The live transcript should show only the other person, not the same words again under your name. Then talk over them briefly: your words still show.
