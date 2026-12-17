// The system-audio MediaStream for a recording. On Windows it is the detected call app's own audio
// (WASAPI process loopback in the native helper, fed through an AudioWorklet), so other sounds on
// the PC stay out of the call. Otherwise, or when per-app capture is unavailable or goes silent
// mid-call, it is Chromium's default-device loopback from getDisplayMedia. Stopping the returned
// stream's tracks releases everything.
function openDefaultDeviceStream() {
  return navigator.mediaDevices.getDisplayMedia({ audio: true, video: true })
}

type FallbackResult = { reason: string; message: string }

// subscribe: installs the handler for a mid-call fallback (replaying one that arrived early) and
// returns the function that stops listening.
async function openProcessStream(
  sampleRate: number,
  subscribe: (handler: (result: FallbackResult) => void) => () => void,
): Promise<MediaStream> {
  const bridge = window.meetingRecorder
  const context = new AudioContext({ sampleRate, latencyHint: "interactive" })
  const cleanups: Array<() => void> = []
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const cleanup of cleanups) cleanup()
    void bridge.stopSystemAudio?.()
    if (context.state !== "closed") void context.close()
  }
  try {
    // Vite copies the worklet next to the bundle for this pattern.
    await context.audioWorklet.addModule(new URL("./system-audio-worklet.js", import.meta.url).href)
    await context.resume()
    const feed = new AudioWorkletNode(context, "ember-pcm-feed", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    })
    const destination = context.createMediaStreamDestination()
    feed.connect(destination)
    const offPcm = bridge.onSystemAudioPcm!((samples) => feed.port.postMessage(samples, [samples]))
    cleanups.push(offPcm)
    let fallback: MediaStream | null = null
    cleanups.push(() => fallback?.getTracks().forEach((track) => track.stop()))
    cleanups.push(
      subscribe((result) => {
        console.warn(result.message)
        offPcm()
        // Same graph, new source: the recording carries on with the default device.
        openDefaultDeviceStream()
          .then((stream) => {
            stream.getVideoTracks().forEach((track) => track.stop())
            if (closed) {
              stream.getTracks().forEach((track) => track.stop())
              return
            }
            const tracks = stream.getAudioTracks()
            if (tracks.length === 0) throw new Error("System audio capture returned no audio track.")
            fallback = stream
            context.createMediaStreamSource(new MediaStream(tracks)).connect(destination)
            feed.disconnect()
          })
          .catch((error: unknown) => console.error("Default-device system audio failed:", (error as Error)?.message || error))
      }),
    )
    const [track] = destination.stream.getAudioTracks()
    const stopTrack = track.stop.bind(track)
    track.stop = () => {
      stopTrack()
      close()
    }
    return new MediaStream([track])
  } catch (error) {
    close()
    throw error
  }
}

export async function openSystemStream(): Promise<MediaStream> {
  const bridge = window.meetingRecorder
  if (bridge.platform === "win32" && bridge.startSystemAudio && bridge.onSystemAudioPcm && bridge.onSystemAudioFallback) {
    // Listen before starting: a fallback that fires while start is resolving is kept for the stream.
    let early: FallbackResult | null = null
    let handler: ((result: FallbackResult) => void) | null = null
    const offFallback = bridge.onSystemAudioFallback((result) => {
      if (handler) handler(result)
      else early ||= result
    })
    const subscribe = (next: (result: FallbackResult) => void) => {
      handler = next
      // Main holds back a fallback until the recorder says it can handle one.
      bridge.systemAudioReady?.()
      if (early) next(early)
      return offFallback
    }
    try {
      const result = await bridge.startSystemAudio()
      if (result.mode === "process") return await openProcessStream(result.sampleRate, subscribe)
      offFallback()
    } catch (error) {
      offFallback()
      console.warn("Per-app call audio unavailable; using the default device:", (error as Error)?.message || error)
      void bridge.stopSystemAudio?.()
    }
  }
  return openDefaultDeviceStream()
}
