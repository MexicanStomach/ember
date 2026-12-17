import { afterEach, describe, expect, test } from "bun:test"

import { openSystemStream } from "./system-stream"

type Bridge = Record<string, unknown>
const original = { window: (globalThis as { window?: unknown }).window, navigator: (globalThis as { navigator?: unknown }).navigator }

function install(bridge: Bridge, getDisplayMedia: () => Promise<unknown>) {
  ;(globalThis as { window?: unknown }).window = { meetingRecorder: bridge }
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getDisplayMedia } }, configurable: true, writable: true })
}

afterEach(() => {
  ;(globalThis as { window?: unknown }).window = original.window
  Object.defineProperty(globalThis, "navigator", { value: original.navigator, configurable: true, writable: true })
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
})
