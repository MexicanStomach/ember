// The separate Me (raw microphone) and Them (system audio) tracks of a meeting, recorded next to the
// mixed WebM so the transcript afterwards knows who said what. Each is a mono Opus WebM at 32 kbps
// (about 14 MB an hour), streamed to the main process a second at a time. Both are optional: if one
// can't start, the meeting still records the mix.

export type Track = "me" | "them"

export const TRACK_BITS_PER_SECOND = 32000

export interface TrackRecorder {
  track: Track
  recorder: MediaRecorder
  queue: Promise<unknown>
}

interface Options {
  mimeType: string
  send: (track: Track, chunk: ArrayBuffer) => Promise<boolean>
  Recorder?: typeof MediaRecorder
}

export function startTrackRecorder(track: Track, stream: MediaStream, { mimeType, send, Recorder = MediaRecorder }: Options): TrackRecorder | null {
  try {
    const recorder = new Recorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: TRACK_BITS_PER_SECOND })
    const entry: TrackRecorder = { track, recorder, queue: Promise.resolve() }
    recorder.addEventListener("dataavailable", (event) => {
      if (!event.data || event.data.size === 0) return
      entry.queue = entry.queue
        .then(async () => send(track, await event.data.arrayBuffer()))
        .catch((error: unknown) => console.warn(`The ${track} track lost a chunk:`, (error as Error)?.message || error))
    })
    recorder.start(1000)
    return entry
  } catch (error) {
    console.warn(`Couldn't start the ${track} track; recording the mixed file only:`, (error as Error)?.message || error)
    return null
  }
}

// Stops each recorder and waits for its last chunk to be written.
export async function stopTrackRecorders(recorders: TrackRecorder[]) {
  await Promise.all(
    recorders.map(async (entry) => {
      if (entry.recorder.state !== "inactive") {
        await new Promise<void>((resolve) => {
          entry.recorder.addEventListener("stop", () => resolve(), { once: true })
          entry.recorder.addEventListener("error", () => resolve(), { once: true })
          try {
            entry.recorder.stop()
          } catch {
            resolve()
          }
        })
      }
      await entry.queue
    }),
  )
}

// A mono copy of a node's audio to record from: an Audio graph destination with one channel.
export function monoDestination(context: AudioContext, source: AudioNode): MediaStreamAudioDestinationNode {
  const destination = context.createMediaStreamDestination()
  destination.channelCount = 1
  destination.channelCountMode = "explicit"
  destination.channelInterpretation = "speakers"
  source.connect(destination)
  return destination
}
