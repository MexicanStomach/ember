import { afterEach, describe, expect, test } from "bun:test"

import { openSystemStream } from "./system-stream"

type Bridge = Record<string, unknown>
const scope = globalThis as Record<string, unknown>
const original = {
  window: scope.window,
  navigator: scope.navigator,
  AudioContext: scope.AudioContext,
  AudioWorkletNode: scope.AudioWorkletNode,
  MediaStream: scope.MediaStream,
}

// Just enough of Web Audio for openSystemStream's per-app path.
const graph: string[] = []
class FakeTrack {
  stopped = false
  stop() {
    this.stopped = true
  }
}
class FakeAudioContext {
  state = "running"
  audioWorklet = { addModule: async () => {} }
  constructor(public options: unknown) {}
  async resume() {}
  async close() {
    this.state = "closed"
  }
  createMediaStreamDestination() {
    const track = new FakeTrack()
    return { stream: { getAudioTracks: () => [track], getTracks: () => [track] } }
  }
  createMediaStreamSource() {
    return { connect: () => graph.push("default device connected") }
  }
}
class FakeWorkletNode {
  port = { postMessage: () => {} }
  connect() {}
  disconnect() {
    graph.push("feed disconnected")
  }
}
class FakeMediaStream {
  constructor(public tracks: unknown[] = []) {}
  getAudioTracks() {
    return this.tracks
  }
  getTracks() {
    return this.tracks
  }
}

function installAudio() {
  graph.length = 0
  scope.AudioContext = FakeAudioContext
  scope.AudioWorkletNode = FakeWorkletNode
  scope.MediaStream = FakeMediaStream
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// A Windows bridge whose helper reports process mode; `during` runs while start is in flight.
function windowsBridge(calls: string[], { during }: { during?: (fallback: (result: { reason: string; message: string }) => void) => void } = {}) {
  let fallback: ((result: { reason: string; message: string }) => void) | null = null
  const bridge = {
    platform: "win32",
    startSystemAudio: async () => {
      calls.push("startSystemAudio")
      if (fallback) during?.(fallback)
      return { mode: "process", sampleRate: 48000, pids: [1] }
    },
    stopSystemAudio: async () => calls.push("stopSystemAudio"),
    systemAudioReady: () => calls.push("systemAudioReady"),
    onSystemAudioPcm: () => (calls.push("onSystemAudioPcm"), () => {}),
    onSystemAudioFallback: (handler: (result: { reason: string; message: string }) => void) => {
      calls.push("onSystemAudioFallback")
      fallback = handler
      return () => {
        if (fallback === handler) fallback = null
      }
    },
    fire: (result: { reason: string; message: string }) => fallback?.(result),
  }
  return bridge
}

function install(bridge: Bridge, getDisplayMedia: () => Promise<unknown>) {
  ;(globalThis as { window?: unknown }).window = { meetingRecorder: bridge }
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getDisplayMedia } }, configurable: true, writable: true })
}

afterEach(() => {
  scope.window = original.window
  Object.defineProperty(globalThis, "navigator", { value: original.navigator, configurable: true, writable: true })
  scope.AudioContext = original.AudioContext
  scope.AudioWorkletNode = original.AudioWorkletNode
  scope.MediaStream = original.MediaStream
})

describe("system audio stream", () => {
  test("macOS uses the default-device loopback and never touches the Windows per-app path", async () => {
    const calls: string[] = []
    const stream = { id: "display" }
    install(
      {
        platform: "darwin",
        startSystemAudio: async () => calls.push("startSystemAudio"),
        stopSystemAudio: async () => calls.push("stopSystemAudio"),
        onSystemAudioPcm: () => (calls.push("onSystemAudioPcm"), () => {}),
        onSystemAudioFallback: () => (calls.push("onSystemAudioFallback"), () => {}),
      },
      async () => (calls.push("getDisplayMedia"), stream),
    )
    expect(await openSystemStream()).toBe(stream as unknown as MediaStream)
    expect(calls).toEqual(["getDisplayMedia"])
  })

  test("Windows listens for a fallback before starting, and one that fires during start still switches", async () => {
    installAudio()
    const calls: string[] = []
    const displayTrack = new FakeTrack()
    const bridge = windowsBridge(calls, { during: (fallback) => fallback({ reason: "silent", message: "process loopback silent; using default device" }) })
    install(bridge, async () => {
      calls.push("getDisplayMedia")
      return Object.assign(new FakeMediaStream([displayTrack]), { getVideoTracks: () => [] })
    })
    const stream = await openSystemStream()
    await flush()
    expect(calls.indexOf("onSystemAudioFallback")).toBeLessThan(calls.indexOf("startSystemAudio"))
    expect(calls).toContain("systemAudioReady")
    expect(calls).toContain("getDisplayMedia")
    expect(graph).toEqual(["default device connected", "feed disconnected"])
    stream.getTracks().forEach((track) => track.stop())
  })

  test("a default-device failure during fallback tells the user the call is microphone-only", async () => {
    installAudio()
    const calls: string[] = []
    const statuses: string[] = []
    const bridge = windowsBridge(calls)
    install(bridge, async () => {
      throw new Error("Permission denied")
    })
    const stream = await openSystemStream({ onStatus: (message) => statuses.push(message) })
    bridge.fire({ reason: "silent", message: "process loopback silent; using default device" })
    await flush()
    expect(statuses).toEqual(["System audio unavailable. Recording your microphone only"])
    stream.getTracks().forEach((track) => track.stop())
  })

  test("a start that falls back to the default device stops listening for fallbacks", async () => {
    installAudio()
    const calls: string[] = []
    const bridge = windowsBridge(calls)
    bridge.startSystemAudio = async () => {
      calls.push("startSystemAudio")
      return { mode: "default", reason: "no-target" } as never
    }
    const display = Object.assign(new FakeMediaStream([]), { getVideoTracks: () => [] })
    install(bridge, async () => display)
    expect(await openSystemStream()).toBe(display as unknown as MediaStream)
    bridge.fire({ reason: "silent", message: "late" })
    expect(calls.filter((call) => call === "getDisplayMedia" || call === "systemAudioReady")).toEqual([])
  })
})
