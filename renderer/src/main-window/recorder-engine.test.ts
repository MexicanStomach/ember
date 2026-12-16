import { describe, expect, test } from "bun:test"

import { isBleed, isSpeech, meanLevelBetween, nextNoiseFloor, reopenDeviceId } from "./recorder-engine"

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
  test("a mic segment is bleed when the system is louder than 1.5x the mic", () => {
    expect(isBleed(0.02, 0.031)).toBe(true)
    expect(isBleed(0.02, 0.03)).toBe(false)
    expect(isBleed(0.02, 0)).toBe(false)
    expect(isBleed(0, 0)).toBe(false)
  })

  test("the system level is averaged over the mic segment's time", () => {
    const history = [
      { at: 1000, rms: 0.5 },
      { at: 2000, rms: 0.1 },
      { at: 3000, rms: 0.3 },
      { at: 4000, rms: 0.9 },
    ]
    expect(meanLevelBetween(history, 1500, 3500)).toBeCloseTo(0.2, 10)
    expect(meanLevelBetween(history, 5000, 6000)).toBe(0)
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
