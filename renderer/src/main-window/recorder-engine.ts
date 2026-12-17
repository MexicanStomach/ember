// Records the mapped microphone and macOS system audio, streams the mixed WebM to the main
// process, and sends 16 kHz PCM segments from each source for live transcription.
// Ported unchanged in behaviour from the original recorder renderer. On Windows the live path
// adapts to the room's noise, cancels echo, drops speaker bleed and survives microphone changes.

import { openSystemStream } from "./system-stream"
import { monoDestination, startTrackRecorder, stopTrackRecorders, type TrackRecorder } from "./track-recorder"

type Source = "microphone" | "system"

interface LiveCapture {
  flush(): void
  disconnect(): void
}

interface Level {
  at: number
  rms: number
}

interface Session {
  audioContext: AudioContext
  microphoneStream: MediaStream
  // The live-transcription copy of the microphone (echo-cancelled on Windows). The same stream elsewhere.
  liveMicrophoneStream: MediaStream
  microphoneSource: MediaStreamAudioSourceNode
  liveMicrophoneSource: MediaStreamAudioSourceNode
  // Stable nodes the microphone feeds, so a reopened microphone slots in without stopping anything.
  microphoneBus: GainNode
  liveMicrophoneBus: GainNode
  preferredDeviceId: string
  microphoneDeviceId: string
  systemStream: MediaStream
  destination: MediaStreamAudioDestinationNode
  recorder: MediaRecorder
  chunkQueue: Promise<unknown>
  // The separate Me / Them tracks beside the mix (either may be missing) and the nodes they record.
  trackRecorders: TrackRecorder[]
  trackDestinations: MediaStreamAudioDestinationNode[]
  transcriptQueue: Promise<unknown>
  pendingSegments: Set<Promise<unknown>>
  livePcm: LiveCapture[]
  windows: boolean
  reopening: boolean
  reopenAgain: boolean
  deviceChangeTimer: ReturnType<typeof setTimeout> | null
  onDeviceChange: (() => void) | null
}

const SAMPLE_RATE = 16000
// Hard cap of one live segment, and how much of its end starts the next one so no word is cut.
const WINDOWS_SEGMENT_SECONDS = 8
const WINDOWS_OVERLAP_SECONDS = 0.3
const LEVEL_HISTORY_MS = 20000

// The room's background level, followed slowly and only through quiet frames.
export function nextNoiseFloor(floor: number, rms: number): number {
  if (!(floor > 0)) return rms
  if (rms >= floor * 2) return floor
  return floor + 0.05 * (rms - floor)
}

export function isSpeech(rms: number, floor: number): boolean {
  return rms >= speechThreshold(floor)
}

function speechThreshold(floor: number) {
  return Math.max(0.004, floor * 3)
}

// Bleed checks compare the two sources in 20 ms frames.
const FRAME_MS = 20

// The microphone mostly hearing the speakers: never with echo cancellation on; otherwise the
// mic stayed under 1.5x the system on at least 80% of the frames the system was speaking, and
// never got loud itself. Talking over the other side on a headset has loud mic frames, so it stays.
export function isBleedFrames(micFrames: number[], sysFrames: number[], floor: number, echoCancelled: boolean): boolean {
  if (echoCancelled) return false
  let peak = 0
  for (const level of micFrames) peak = Math.max(peak, level)
  if (peak >= Math.max(floor * 6, 0.02)) return false
  const frames = Math.min(micFrames.length, sysFrames.length)
  let systemActive = 0
  let micQuieter = 0
  for (let index = 0; index < frames; index += 1) {
    if (!isSpeech(sysFrames[index], 0)) continue
    systemActive += 1
    if (micFrames[index] < sysFrames[index] * 1.5) micQuieter += 1
  }
  return systemActive > 0 && micQuieter >= systemActive * 0.8
}

// The system frame level at each of these times (the nearest frame within half a frame), else 0.
export function framesAt(history: Level[], times: number[]): number[] {
  let cursor = 0
  return times.map((at) => {
    while (cursor < history.length && history[cursor].at < at - FRAME_MS / 2) cursor += 1
    let best: Level | null = null
    for (let index = cursor; index < history.length && history[index].at <= at + FRAME_MS / 2; index += 1) {
      if (!best || Math.abs(history[index].at - at) < Math.abs(best.at - at)) best = history[index]
    }
    return best ? best.rms : 0
  })
}

// Per-frame RMS of one audio callback, each stamped with the time it ended.
function frameLevels(input: Float32Array, sampleRate: number, endedAt: number): Level[] {
  const size = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000))
  const levels: Level[] = []
  for (let start = 0; start < input.length; start += size) {
    const end = Math.min(input.length, start + size)
    let energy = 0
    for (let index = start; index < end; index += 1) energy += input[index] ** 2
    levels.push({ at: endedAt - ((input.length - end) / sampleRate) * 1000, rms: Math.sqrt(energy / (end - start)) })
  }
  return levels
}

// The microphone to reopen after a change: the same one, else the system default, else any input.
export function reopenDeviceId(devices: MediaDeviceInfo[], preferredDeviceId: string): string | null {
  const inputs = devices.filter((device) => device.kind === "audioinput")
  return (
    inputs.find((device) => device.deviceId === preferredDeviceId)?.deviceId ||
    inputs.find((device) => device.deviceId === "default")?.deviceId ||
    inputs[0]?.deviceId ||
    null
  )
}

let activeSession: Session | null = null
let onStatus: (message: string) => void = () => {}

export function setEngineStatusHandler(handler: (message: string) => void) {
  onStatus = handler
}

function normalizeLabel(label: string | undefined) {
  return String(label || "")
    .replace(/\s+\([^)]*\)\s*$/, "")
    .trim()
    .toLocaleLowerCase()
}

// "default" follows the input chosen in macOS System Settings.
function selectMicrophone(devices: MediaDeviceInfo[], preferredLabel: string) {
  const inputs = devices.filter((device) => device.kind === "audioinput")
  if (preferredLabel === "default") {
    const systemDefault = inputs.find((device) => device.deviceId === "default") || inputs[0]
    if (systemDefault) return systemDefault
    throw new Error("No microphone is connected.")
  }
  const selected = inputs.find((device) => normalizeLabel(device.label) === normalizeLabel(preferredLabel))
  if (selected) return selected
  const available = inputs.map((device) => device.label || "unlabeled input").join(", ")
  throw new Error(
    `Microphone “${preferredLabel}” isn't connected. Choose another in Settings → General. Available: ${available || "none"}`,
  )
}

function selectMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]
  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) || ""
}

// The saved recording keeps the microphone raw.
function openRawMicrophone(deviceId: string) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: { exact: deviceId },
      autoGainControl: false,
      echoCancellation: false,
      noiseSuppression: false,
    },
  })
}

async function openPreferredMicrophone(preferredLabel: string) {
  const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true })
  permissionStream.getTracks().forEach((track) => track.stop())
  const devices = await navigator.mediaDevices.enumerateDevices()
  const microphone = selectMicrophone(devices, preferredLabel)
  return { deviceId: microphone.deviceId, stream: await openRawMicrophone(microphone.deviceId) }
}

// Live transcription hears the microphone with echo cancellation on Windows, so less of the
// speakers reaches it. Falls back to the raw stream if the device can't be opened twice.
async function openLiveMicrophone(deviceId: string, raw: MediaStream, windows: boolean) {
  if (!windows) return raw
  let live: MediaStream
  try {
    live = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        autoGainControl: false,
        echoCancellation: true,
        noiseSuppression: false,
      },
    })
  } catch (error) {
    console.warn("Echo-cancelled microphone unavailable; live transcription uses the raw microphone:", (error as Error).message)
    return raw
  }
  // Chromium can apply one processing config to every capture of a device. Two configs fighting
  // over one microphone helps neither, so the already echo-cancelled raw stream serves both.
  if (echoCancellationOn(raw)) {
    console.warn("raw mic is echo-cancelled; using single stream")
    stopStreams(live)
    return raw
  }
  return live
}

function echoCancellationOn(stream: MediaStream) {
  return stream.getAudioTracks()[0]?.getSettings().echoCancellation === true
}

function stopStreams(...streams: MediaStream[]) {
  for (const stream of new Set(streams)) stream.getTracks().forEach((track) => track.stop())
}

function downsample(samples: Float32Array, inputRate: number, outputRate = SAMPLE_RATE) {
  if (inputRate === outputRate) return new Float32Array(samples)
  const ratio = inputRate / outputRate
  const output = new Float32Array(Math.round(samples.length / ratio))
  for (let index = 0; index < output.length; index += 1) {
    const start = Math.floor(index * ratio)
    const end = Math.min(samples.length, Math.floor((index + 1) * ratio))
    let sum = 0
    for (let source = start; source < end; source += 1) sum += samples[source]
    output[index] = sum / Math.max(1, end - start)
  }
  return output
}

interface Segment {
  source: Source
  samples: ArrayBuffer
  startedAt: number | null
  endedAt: number
}

interface CaptureOptions {
  // Windows: noise-adaptive speech detection and 8 s segments that overlap by 0.3 s.
  adaptive: boolean
  // Where this source records its 20 ms frame levels, for bleed checks on the other source.
  levels?: Level[]
  // A microphone segment is dropped when it is only this source heard through the speakers.
  bleedFrom?: Level[]
  // Whether the live microphone has echo cancellation on, which already removes the speakers.
  echoCancelled?: () => boolean
}

function createLivePcmCapture(
  audioContext: AudioContext,
  sourceNode: AudioNode,
  source: Source,
  send: (segment: Segment) => void,
  options: CaptureOptions,
): LiveCapture {
  const processor = audioContext.createScriptProcessor(4096, 1, 1)
  const silence = audioContext.createGain()
  silence.gain.value = 0
  sourceNode.connect(processor)
  processor.connect(silence)
  silence.connect(audioContext.destination)

  const maxSeconds = options.adaptive ? WINDOWS_SEGMENT_SECONDS : 6
  let active = false
  let buffered: Float32Array[] = []
  let sampleCount = 0
  let silentSamples = 0
  let segmentStartedAt: number | null = null
  let frames: Level[] = []
  let noiseFloor = 0

  function reset() {
    active = false
    buffered = []
    sampleCount = 0
    silentSamples = 0
    segmentStartedAt = null
    frames = []
  }

  // continuing: the segment hit the length cap mid-speech, so its last 0.3 s opens the next one.
  function submit(continuing = false) {
    if (sampleCount < SAMPLE_RATE * 0.7) {
      reset()
      return
    }
    const segment = new Float32Array(sampleCount)
    let offset = 0
    for (const chunk of buffered) {
      segment.set(chunk, offset)
      offset += chunk.length
    }
    const capturedStartedAt = segmentStartedAt
    const capturedEndedAt = Date.now() - (silentSamples / SAMPLE_RATE) * 1000
    const micFrames = frames
    reset()
    if (continuing) {
      const overlap = segment.slice(segment.length - Math.round(SAMPLE_RATE * WINDOWS_OVERLAP_SECONDS))
      active = true
      buffered = [overlap]
      sampleCount = overlap.length
      segmentStartedAt = capturedEndedAt - WINDOWS_OVERLAP_SECONDS * 1000
      frames = micFrames.filter((frame) => frame.at >= (segmentStartedAt as number))
    }
    if (options.bleedFrom) {
      const mic = micFrames.map((frame) => frame.rms)
      const system = framesAt(options.bleedFrom, micFrames.map((frame) => frame.at))
      if (isBleedFrames(mic, system, noiseFloor, options.echoCancelled?.() ?? false)) {
        console.info(`Dropped a microphone segment as speaker bleed (mic peak ${Math.max(...mic).toFixed(4)})`)
        return
      }
    }
    send({ source, samples: segment.buffer, startedAt: capturedStartedAt, endedAt: capturedEndedAt })
  }

  processor.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0)
    let energy = 0
    for (let index = 0; index < input.length; index += 1) energy += input[index] ** 2
    const rms = Math.sqrt(energy / input.length)
    const pcm = downsample(input, audioContext.sampleRate)
    const now = Date.now()
    const frameLevelsNow = options.levels || options.bleedFrom ? frameLevels(input, audioContext.sampleRate, now) : []

    if (options.levels) {
      options.levels.push(...frameLevelsNow)
      while (options.levels.length && options.levels[0].at < now - LEVEL_HISTORY_MS) options.levels.shift()
    }
    let speech: boolean
    let silent: boolean
    if (options.adaptive) {
      noiseFloor = nextNoiseFloor(noiseFloor, rms)
      speech = isSpeech(rms, noiseFloor)
      silent = rms < (speechThreshold(noiseFloor) * 2) / 3
    } else {
      speech = rms >= 0.009
      silent = rms < 0.006
    }

    if (speech && !active) {
      active = true
      segmentStartedAt = Date.now()
    }
    if (!active) return
    buffered.push(pcm)
    sampleCount += pcm.length
    if (options.bleedFrom) frames.push(...frameLevelsNow)
    silentSamples = silent ? silentSamples + pcm.length : 0

    if (silentSamples >= SAMPLE_RATE * 0.55) submit()
    else if (sampleCount >= SAMPLE_RATE * maxSeconds) submit(options.adaptive)
  }

  return {
    flush: () => submit(),
    disconnect: () => {
      processor.onaudioprocess = null
      processor.disconnect()
      silence.disconnect()
    },
  }
}

function watchMicrophone(session: Session) {
  for (const stream of new Set([session.microphoneStream, session.liveMicrophoneStream])) {
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => void reopenMicrophone(session, "ended"), { once: true })
    }
  }
}

// Whether the open microphone is still the one to use: live, and the device it should be.
async function microphoneHealthy(session: Session, devices: MediaDeviceInfo[]) {
  const track = session.microphoneStream.getAudioTracks()[0]
  if (!track || track.readyState !== "live") return false
  // The echo-cancelled copy live transcription hears can end on its own too.
  const liveTrack = session.liveMicrophoneStream.getAudioTracks()[0]
  if (!liveTrack || liveTrack.readyState !== "live") return false
  if (reopenDeviceId(devices, session.preferredDeviceId) !== session.microphoneDeviceId) return false
  // "default" moves when Windows switches the default input (a headset connecting, say).
  if (session.microphoneDeviceId === "default") {
    const systemDefault = devices.find((device) => device.kind === "audioinput" && device.deviceId === "default")
    const groupId = track.getSettings().groupId
    if (systemDefault && groupId && systemDefault.groupId && systemDefault.groupId !== groupId) return false
  }
  return true
}

// Reopens the microphone after it disconnects or the devices change, without stopping the recording.
async function reopenMicrophone(session: Session, reason: "ended" | "devicechange") {
  if (activeSession !== session) return
  if (session.reopening) {
    session.reopenAgain = true
    return
  }
  session.reopening = true
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    if (await microphoneHealthy(session, devices)) return
    const deviceId = reopenDeviceId(devices, session.preferredDeviceId)
    if (!deviceId) {
      console.warn("Microphone disconnected and no other input is available; waiting for one.")
      onStatus("Microphone disconnected — recording system audio until one is connected")
      return
    }
    const raw = await openRawMicrophone(deviceId)
    let live: MediaStream = raw
    let microphoneSource: MediaStreamAudioSourceNode | null = null
    let liveMicrophoneSource: MediaStreamAudioSourceNode | null = null
    try {
      live = await openLiveMicrophone(deviceId, raw, session.windows)
      if (activeSession !== session) throw new Error("The recording ended while the microphone reopened.")
      microphoneSource = session.audioContext.createMediaStreamSource(raw)
      liveMicrophoneSource = live === raw ? microphoneSource : session.audioContext.createMediaStreamSource(live)
    } catch (error) {
      // Nothing half-opened is left running.
      microphoneSource?.disconnect()
      liveMicrophoneSource?.disconnect()
      stopStreams(raw, live)
      if (activeSession !== session) return
      throw error
    }
    // The old microphone is let go completely: its nodes leave the graph and its tracks stop.
    session.microphoneSource.disconnect()
    if (session.liveMicrophoneSource !== session.microphoneSource) session.liveMicrophoneSource.disconnect()
    stopStreams(session.microphoneStream, session.liveMicrophoneStream)
    session.microphoneStream = raw
    session.liveMicrophoneStream = live
    session.microphoneSource = microphoneSource
    session.microphoneSource.connect(session.microphoneBus)
    session.liveMicrophoneSource = liveMicrophoneSource
    session.liveMicrophoneSource.connect(session.liveMicrophoneBus)
    session.microphoneDeviceId = deviceId
    watchMicrophone(session)
    const label = raw.getAudioTracks()[0]?.label || deviceId
    console.log(`mic reopened (${reason}): ${label}`)
    onStatus(`Recording ${label} + system audio`)
  } catch (error) {
    console.error("Microphone reopen failed:", (error as Error).message)
  } finally {
    session.reopening = false
    if (session.reopenAgain) {
      session.reopenAgain = false
      void reopenMicrophone(session, reason)
    }
  }
}

async function startRecording({
  microphoneLabel = "Microphone",
  mappedSystemOutputLabel = "System Audio",
  inPerson = false,
}: {
  microphoneLabel?: string
  mappedSystemOutputLabel?: string
  inPerson?: boolean
}) {
  if (activeSession) throw new Error("A recording is already active.")
  onStatus("Opening microphone and system audio…")
  const windows = window.meetingRecorder.platform === "win32"
  let microphoneStream: MediaStream | undefined
  let liveMicrophoneStream: MediaStream | undefined
  let systemStream: MediaStream | undefined
  let audioContext: AudioContext | undefined

  try {
    const microphone = await openPreferredMicrophone(microphoneLabel)
    microphoneStream = microphone.stream
    liveMicrophoneStream = await openLiveMicrophone(microphone.deviceId, microphoneStream, windows)
    systemStream = await openSystemStream({ onStatus: (message) => onStatus(message) })
    const systemAudioTracks = systemStream.getAudioTracks()
    if (systemAudioTracks.length === 0) {
      throw new Error(
        `System audio capture returned no audio track. Check recording permissions and that “${mappedSystemOutputLabel}” is the active output.`,
      )
    }
    systemStream.getVideoTracks().forEach((track) => track.stop())

    audioContext = new AudioContext({ latencyHint: "interactive" })
    await audioContext.resume()
    const mix = audioContext.createGain()
    const destination = audioContext.createMediaStreamDestination()
    const microphoneBus = audioContext.createGain()
    const liveMicrophoneBus = audioContext.createGain()
    const microphoneSource = audioContext.createMediaStreamSource(microphoneStream)
    const liveMicrophoneSource =
      liveMicrophoneStream === microphoneStream ? microphoneSource : audioContext.createMediaStreamSource(liveMicrophoneStream)
    const systemSource = audioContext.createMediaStreamSource(new MediaStream(systemAudioTracks))
    microphoneSource.connect(microphoneBus)
    liveMicrophoneSource.connect(liveMicrophoneBus)
    microphoneBus.connect(mix)
    systemSource.connect(mix)
    mix.connect(destination)

    const mimeType = selectMimeType()
    const recorder = new MediaRecorder(destination.stream, mimeType ? { mimeType, audioBitsPerSecond: 128000 } : undefined)
    const session: Session = {
      audioContext,
      microphoneStream,
      liveMicrophoneStream,
      microphoneSource,
      liveMicrophoneSource,
      microphoneBus,
      liveMicrophoneBus,
      preferredDeviceId: microphone.deviceId,
      microphoneDeviceId: microphone.deviceId,
      systemStream,
      destination,
      recorder,
      chunkQueue: Promise.resolve(),
      trackRecorders: [],
      trackDestinations: [],
      transcriptQueue: Promise.resolve(),
      pendingSegments: new Set(),
      livePcm: [],
      windows,
      reopening: false,
      reopenAgain: false,
      deviceChangeTimer: null,
      onDeviceChange: null,
    }
    // On Windows segments go to the main process as they're ready; it queues them (capped) while
    // the model loads. Elsewhere each waits for the one before, as before.
    const send = (segment: Segment) => {
      if (!windows) {
        session.transcriptQueue = session.transcriptQueue.then(() => window.meetingRecorder.appendLivePcm(segment))
        return
      }
      const delivery = window.meetingRecorder
        .appendLivePcm(segment)
        .catch((error: unknown) => console.error("Live transcription segment failed:", (error as Error)?.message || error))
        .finally(() => session.pendingSegments.delete(delivery))
      session.pendingSegments.add(delivery)
    }
    const systemLevels: Level[] = []
    session.livePcm = [
      createLivePcmCapture(audioContext, liveMicrophoneBus, "microphone", send, {
        adaptive: windows,
        bleedFrom: windows ? systemLevels : undefined,
        // Read each time: a reopened microphone may come back with or without it. On Windows it can't
        // be trusted to remove the call: Chromium only cancels audio it plays itself, and the call
        // plays from Zoom, Teams or a browser, so the level check runs either way.
        echoCancelled: () => !windows && echoCancellationOn(session.liveMicrophoneStream),
      }),
      createLivePcmCapture(audioContext, systemSource, "system", send, {
        adaptive: windows,
        levels: windows ? systemLevels : undefined,
      }),
    ]

    recorder.addEventListener("dataavailable", (event) => {
      if (!event.data || event.data.size === 0) return
      session.chunkQueue = session.chunkQueue.then(async () => {
        await window.meetingRecorder.appendChunk(await event.data.arrayBuffer())
      })
    })
    recorder.start(1000)
    // The live bus carries the echo-cancelled microphone on Windows (and the raw one when that's
    // unavailable, or on macOS, where it is the same stream), so the Me track holds no call audio.
    const trackSources = meetingTrackSources<AudioNode>({ inPerson, microphone: microphoneBus, liveMicrophone: liveMicrophoneBus, system: systemSource })
    if (trackSources) startTracks(session, trackSources, mimeType)
    activeSession = session
    if (windows) {
      watchMicrophone(session)
      session.onDeviceChange = () => {
        if (session.deviceChangeTimer) clearTimeout(session.deviceChangeTimer)
        session.deviceChangeTimer = setTimeout(() => {
          session.deviceChangeTimer = null
          void reopenMicrophone(session, "devicechange")
        }, 500)
      }
      navigator.mediaDevices.addEventListener("devicechange", session.onDeviceChange)
    }
    onStatus(`Recording ${microphoneLabel} + ${mappedSystemOutputLabel}`)
    return {
      mimeType: recorder.mimeType,
      microphoneLabel,
      systemAudioTracks: systemAudioTracks.map((track) => track.label || "System audio"),
    }
  } catch (error) {
    if (microphoneStream) stopStreams(microphoneStream, liveMicrophoneStream || microphoneStream)
    systemStream?.getTracks().forEach((track) => track.stop())
    if (audioContext && audioContext.state !== "closed") await audioContext.close()
    onStatus(`Recorder error: ${(error as Error).message}`)
    throw error
  }
}

// The nodes that feed the separate Me / Them tracks, or null for none. In person the whole room is
// on the microphone, so there is no Me / Them split: only the mixed file is recorded and transcribed.
// Me prefers the echo-cancelled live microphone, so speaker audio from the call doesn't bleed into
// your track; without one it falls back to the raw microphone.
export function meetingTrackSources<T>({
  inPerson,
  microphone,
  liveMicrophone,
  system,
}: {
  inPerson: boolean
  microphone: T
  liveMicrophone?: T | null
  system: T
}): { me: T; them: T } | null {
  if (inPerson) return null
  return { me: liveMicrophone || microphone, them: system }
}

// Me = the (live) microphone bus (survives a reopened microphone), Them = the system audio, each its
// own file. Best effort: a track that can't start is skipped and the mix records as normal.
function startTracks(session: Session, sources: { me: AudioNode; them: AudioNode }, mimeType: string) {
  for (const track of ["me", "them"] as const) {
    try {
      const destination = monoDestination(session.audioContext, sources[track])
      session.trackDestinations.push(destination)
      const recorder = startTrackRecorder(track, destination.stream, {
        mimeType,
        send: (name, chunk) => window.meetingRecorder.appendTrackChunk(name, chunk),
      })
      if (recorder) session.trackRecorders.push(recorder)
    } catch (error) {
      console.warn(`Couldn't start the ${track} track; recording the mixed file only:`, (error as Error)?.message || error)
    }
  }
}

async function requestScreenPermission({ mappedSystemOutputLabel = "System Audio" }) {
  onStatus("Requesting Screen Recording permission…")
  let stream: MediaStream | undefined
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true })
    if (stream.getVideoTracks().length === 0) throw new Error("Screen recording access was not granted.")
    if (stream.getAudioTracks().length === 0) {
      throw new Error(`System audio access was not granted for “${mappedSystemOutputLabel}”.`)
    }
    return {
      videoTracks: stream.getVideoTracks().map((track) => track.label || "Screen"),
      audioTracks: stream.getAudioTracks().map((track) => track.label || "System audio"),
    }
  } finally {
    stream?.getTracks().forEach((track) => track.stop())
  }
}

async function stopRecording() {
  const session = activeSession
  if (!session) throw new Error("No recording is active.")
  onStatus("Finishing live transcript…")
  if (session.onDeviceChange) navigator.mediaDevices.removeEventListener("devicechange", session.onDeviceChange)
  if (session.deviceChangeTimer) clearTimeout(session.deviceChangeTimer)
  for (const capture of session.livePcm) capture.flush()
  await session.transcriptQueue
  await Promise.all(session.pendingSegments)
  for (const capture of session.livePcm) capture.disconnect()

  await new Promise<void>((resolve, reject) => {
    session.recorder.addEventListener("stop", () => resolve(), { once: true })
    session.recorder.addEventListener(
      "error",
      (event) => reject((event as unknown as { error?: Error }).error || new Error("MediaRecorder failed.")),
      { once: true },
    )
    session.recorder.stop()
  })
  await session.chunkQueue
  await stopTrackRecorders(session.trackRecorders)
  // Cleared first so a microphone track ending here isn't taken for a disconnect.
  activeSession = null
  stopStreams(session.microphoneStream, session.liveMicrophoneStream)
  session.systemStream.getTracks().forEach((track) => track.stop())
  session.destination.stream.getTracks().forEach((track) => track.stop())
  for (const destination of session.trackDestinations) destination.stream.getTracks().forEach((track) => track.stop())
  await session.audioContext.close()
  onStatus("Preparing final notes…")
  return { stopped: true }
}

let installed = false

// Answers start/stop commands from the main process. Installed once per window.
export function installRecorderEngine() {
  if (installed) return
  installed = true
  window.meetingRecorder.onCommand(async ({ id, action, payload }) => {
    try {
      let result: unknown
      if (action === "start") result = await startRecording(payload)
      else if (action === "stop") result = await stopRecording()
      else if (action === "request-screen-permission") result = await requestScreenPermission(payload)
      else if (action === "request-microphone-permission" || action === "request-camera-permission") {
        const stream = await navigator.mediaDevices.getUserMedia(action === "request-camera-permission" ? { video: true } : { audio: true })
        stream.getTracks().forEach((track) => track.stop())
        result = { granted: true }
      }
      else throw new Error(`Unknown recorder command: ${action}`)
      window.meetingRecorder.completeCommand(id, result)
    } catch (error) {
      window.meetingRecorder.failCommand(id, error)
    }
  })
}
