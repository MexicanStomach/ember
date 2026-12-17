import { describe, expect, test } from "bun:test"

import { startTrackRecorder, stopTrackRecorders, TRACK_BITS_PER_SECOND } from "./track-recorder"

type Listener = (event: { data: Blob }) => void

class FakeRecorder {
  static made: FakeRecorder[] = []
  listeners: Record<string, Array<(event: unknown) => void>> = {}
  started: number | null = null
  state = "inactive"
  constructor(
    public stream: MediaStream,
    public options?: MediaRecorderOptions,
  ) {
    FakeRecorder.made.push(this)
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    ;(this.listeners[type] ||= []).push(listener)
  }
  start(timeslice: number) {
    this.started = timeslice
    this.state = "recording"
  }
  stop() {
    this.state = "inactive"
    for (const listener of this.listeners.stop || []) listener({})
  }
  emit(bytes: number[]) {
    for (const listener of (this.listeners.dataavailable || []) as Listener[]) listener({ data: new Blob([new Uint8Array(bytes)]) })
  }
}

const stream = {} as MediaStream

describe("separate Me / Them track recorders", () => {
  test("record Opus at 32 kbps in one-second chunks, sent in order with their track", async () => {
    FakeRecorder.made = []
    const sent: Array<[string, number[]]> = []
    const recorder = startTrackRecorder("them", stream, {
      mimeType: "audio/webm;codecs=opus",
      Recorder: FakeRecorder as unknown as typeof MediaRecorder,
      send: async (track, chunk) => {
        sent.push([track, [...new Uint8Array(chunk)]])
        return true
      },
    })
    expect(recorder).not.toBeNull()
    const fake = FakeRecorder.made[0]
    expect(fake.options).toEqual({ mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: TRACK_BITS_PER_SECOND })
    expect(TRACK_BITS_PER_SECOND).toBe(32000)
    expect(fake.started).toBe(1000)
    fake.emit([1, 2])
    fake.emit([3])
    await stopTrackRecorders([recorder!])
    expect(sent).toEqual([
      ["them", [1, 2]],
      ["them", [3]],
    ])
  })

  test("a recorder that can't start is skipped with a warning", () => {
    const warnings: unknown[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "))
    try {
      const Broken = class {
        constructor() {
          throw new Error("no encoder")
        }
      }
      const recorder = startTrackRecorder("me", stream, {
        mimeType: "",
        Recorder: Broken as unknown as typeof MediaRecorder,
        send: async () => true,
      })
      expect(recorder).toBeNull()
    } finally {
      console.warn = original
    }
    expect(String(warnings[0])).toContain("me track")
  })

  test("a failed chunk write is logged and later chunks still go", async () => {
    FakeRecorder.made = []
    const sent: number[][] = []
    const original = console.warn
    console.warn = () => {}
    try {
      const recorder = startTrackRecorder("me", stream, {
        mimeType: "",
        Recorder: FakeRecorder as unknown as typeof MediaRecorder,
        send: async (_track, chunk) => {
          const bytes = [...new Uint8Array(chunk)]
          if (bytes[0] === 9) throw new Error("disk full")
          sent.push(bytes)
          return true
        },
      })
      FakeRecorder.made[0].emit([9])
      FakeRecorder.made[0].emit([4])
      await stopTrackRecorders([recorder!])
    } finally {
      console.warn = original
    }
    expect(sent).toEqual([[4]])
  })
})
