import { describe, expect, test } from "bun:test"

// @ts-expect-error: a plain JS AudioWorklet module
import { PcmFeed } from "./system-audio-worklet.js"

const RATE = 48000
const BLOCK = 128
const MAX_DROP = Math.round(RATE * 0.002) // ~2 ms per block

function block(feed: { render(output: Float32Array): void }) {
  const output = new Float32Array(BLOCK)
  feed.render(output)
  return output
}

function constant(seconds: number, value = 0.5) {
  return new Float32Array(Math.round(seconds * RATE)).fill(value)
}

describe("per-app call audio feed", () => {
  test("waits for the 60 ms prebuffer only when it first starts", () => {
    const feed = new PcmFeed(RATE)
    feed.push(constant(0.03))
    expect(Math.max(...block(feed))).toBe(0)
    feed.push(constant(0.04))
    expect(Math.max(...block(feed))).toBeGreaterThan(0)
  })

  test("latency over the cap is trimmed gradually, at most ~2 ms per block, without a gap", () => {
    const feed = new PcmFeed(RATE)
    feed.push(constant(0.45)) // well over the 300 ms cap
    let previous: number = feed.buffered
    const target = Math.round(RATE * feed.targetLatency)
    let blocks = 0
    while (feed.buffered > target && blocks < 10000) {
      const output = block(feed)
      // A constant signal stays constant through the crossfaded drops: no clicks, no silence.
      for (const sample of output) expect(sample).toBeCloseTo(0.5, 5)
      const dropped = previous - feed.buffered - BLOCK
      expect(dropped).toBeGreaterThanOrEqual(0)
      expect(dropped).toBeLessThanOrEqual(MAX_DROP)
      previous = feed.buffered
      blocks++
    }
    expect(feed.buffered).toBeLessThanOrEqual(target)
    expect(blocks).toBeGreaterThan(20) // gradual, never one big jump
    // Under the target nothing more is dropped.
    const before = feed.buffered
    block(feed)
    expect(feed.buffered).toBe(before - BLOCK)
  })

  test("an underrun resumes as soon as data arrives, fading in instead of waiting for a prebuffer", () => {
    const feed = new PcmFeed(RATE)
    feed.push(constant(0.07))
    while (feed.buffered >= BLOCK) block(feed)
    const starved = block(feed) // runs out part-way: fades out, then silence
    expect(starved[BLOCK - 1]).toBe(0)
    expect(Math.abs(starved[0])).toBeGreaterThan(0)
    expect(Math.max(...block(feed))).toBe(0)
    // 10 ms arrives: far less than the old 60 ms prebuffer, and it plays straight away.
    feed.push(constant(0.01))
    const resumed = block(feed)
    expect(resumed[0]).toBeLessThan(0.5) // a short fade-in, not a step
    expect(resumed[0]).toBeGreaterThanOrEqual(0)
    expect(resumed[BLOCK - 1]).toBeCloseTo(0.5, 5)
  })

  test("the ring never holds more than one second", () => {
    const feed = new PcmFeed(RATE)
    feed.push(constant(1.5))
    expect(feed.buffered).toBe(RATE)
  })
})
