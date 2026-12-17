import { describe, expect, test } from "bun:test"

import { framesAt, isBleedFrames, isSpeech, meetingTrackSources, nextNoiseFloor, reopenDeviceId } from "./recorder-engine"

describe("adaptive voice detection", () => {
  test("the noise floor follows quiet frames with an EMA of 0.05", () => {
    expect(nextNoiseFloor(0.002, 0.003)).toBeCloseTo(0.00205, 10)
    expect(nextNoiseFloor(0.01, 0.0)).toBeCloseTo(0.0095, 10)
  })

  test("frames at or above twice the floor leave it alone", () => {
    expect(nextNoiseFloor(0.002, 0.004)).toBe(0.002)
    expect(nextNoiseFloor(0.002, 0.05)).toBe(0.002)
  })

  test("an unset floor starts at the first frame", () => {
    expect(nextNoiseFloor(0, 0.003)).toBe(0.003)
  })

  test("speech is three times the floor, never below 0.004", () => {
    expect(isSpeech(0.0039, 0.0001)).toBe(false)
    expect(isSpeech(0.004, 0.0001)).toBe(true)
    expect(isSpeech(0.029, 0.01)).toBe(false)
    expect(isSpeech(0.03, 0.01)).toBe(true)
  })
})

describe("speaker bleed", () => {
  test("headset double-talk: your own voice over the other side is kept", () => {
    const sys = Array.from({ length: 50 }, () => 0.05)
    // A headset hears almost none of the call; you talk over it on a third of the frames.
    const mic = sys.map((_, index) => (index % 3 === 0 ? 0.12 : 0.003))
    expect(isBleedFrames(mic, sys, 0.002, false)).toBe(false)
  })

  test("speakers bleeding into a quiet mic, every frame about 0.4x the system, is dropped", () => {
    const sys = Array.from({ length: 50 }, (_, index) => 0.03 + (index % 5) * 0.002)
    const mic = sys.map((level) => level * 0.4)
    expect(isBleedFrames(mic, sys, 0.002, false)).toBe(true)
  })

  test("a loud mic peak is never bleed, even when most frames are quieter than the system", () => {
    const sys = Array.from({ length: 50 }, () => 0.06)
    const mic = sys.map((level, index) => (index === 10 ? 0.05 : level * 0.4))
    expect(isBleedFrames(mic, sys, 0.002, false)).toBe(false)
  })

  test("an echo-cancelled mic is never treated as bleed", () => {
    const sys = Array.from({ length: 50 }, () => 0.03)
    const mic = sys.map((level) => level * 0.4)
    expect(isBleedFrames(mic, sys, 0.002, true)).toBe(false)
  })

  test("no system audio at the time means no bleed", () => {
    expect(isBleedFrames([0.01, 0.01], [0, 0], 0.002, false)).toBe(false)
    expect(isBleedFrames([], [], 0.002, false)).toBe(false)
  })

  test("system frames are lined up with the mic frames by time", () => {
    const history = [
      { at: 1000, rms: 0.1 },
      { at: 1020, rms: 0.2 },
      { at: 1040, rms: 0.3 },
      { at: 1100, rms: 0.4 },
    ]
    expect(framesAt(history, [1001, 1019, 1041, 1070])).toEqual([0.1, 0.2, 0.3, 0])
  })
})

describe("microphone reopen", () => {
  const input = (deviceId: string) => ({ deviceId, kind: "audioinput", label: deviceId, groupId: "" }) as MediaDeviceInfo
  test("prefers the same device, then the system default, then any input", () => {
    expect(reopenDeviceId([input("default"), input("headset")], "headset")).toBe("headset")
    expect(reopenDeviceId([input("default"), input("laptop")], "headset")).toBe("default")
    expect(reopenDeviceId([input("laptop")], "headset")).toBe("laptop")
    expect(reopenDeviceId([], "headset")).toBe(null)
  })
})

describe("separate Me / Them track sources", () => {
  const microphone = { name: "raw microphone bus" }
  const liveMicrophone = { name: "echo-cancelled live microphone bus" }
  const system = { name: "system audio" }

  test("a call records Me from the echo-cancelled live microphone, so the call's audio doesn't bleed in", () => {
    expect(meetingTrackSources({ inPerson: false, microphone, liveMicrophone, system })).toEqual({ me: liveMicrophone, them: system })
  })

  test("without an echo-cancelled stream Me falls back to the raw microphone", () => {
    expect(meetingTrackSources({ inPerson: false, microphone, liveMicrophone: null, system })).toEqual({ me: microphone, them: system })
  })

  test("an in-person meeting records no extra tracks: the mixed file is used", () => {
    expect(meetingTrackSources({ inPerson: true, microphone, liveMicrophone, system })).toBeNull()
  })
})
