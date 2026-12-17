/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Plays the per-app call audio that arrives over IPC (mono float32 frames posted to the port)
// into the audio graph. A 60 ms prebuffer absorbs IPC jitter when playback first starts. After
// that latency is kept in check gently: once it passes 300 ms, each 128-frame block skips at most
// ~2 ms (crossfaded, so there's no click) until it is back under 120 ms. An underrun fades out,
// outputs silence, and resumes with a short fade-in the moment data arrives again, instead of
// waiting to rebuild the prebuffer (which added 60 ms of silence and latency every time).
const FADE = 16 // samples (~0.3 ms at 48 kHz) of fade or crossfade at each seam

export class PcmFeed {
  constructor(rate) {
    this.capacity = rate
    this.ring = new Float32Array(this.capacity)
    this.read = 0
    this.count = 0
    this.started = false
    this.gap = false
    this.trimming = false
    this.prebuffer = Math.round(rate * 0.06)
    this.maxLatency = Math.round(rate * 0.3)
    this.targetLatency = 0.12
    this.target = Math.round(rate * this.targetLatency)
    this.maxDrop = Math.round(rate * 0.002)
  }

  get buffered() {
    return this.count
  }

  push(samples) {
    for (let index = 0; index < samples.length; index++) {
      if (this.count === this.capacity) {
        // A full second behind: drop the oldest sample (a hard safety net; trimming normally wins).
        this.read = (this.read + 1) % this.capacity
        this.count--
      }
      this.ring[(this.read + this.count) % this.capacity] = samples[index]
      this.count++
    }
  }

  at(offset) {
    return this.ring[(this.read + offset) % this.capacity]
  }

  advance(samples) {
    this.read = (this.read + samples) % this.capacity
    this.count -= samples
  }

  render(output) {
    const length = output.length
    if (!this.started) {
      if (this.count < this.prebuffer) {
        output.fill(0)
        return
      }
      this.started = true
    }
    if (this.count > this.maxLatency) this.trimming = true
    if (this.count <= this.target) this.trimming = false
    let drop = 0
    if (this.trimming) drop = Math.max(0, Math.min(this.maxDrop, this.count - this.target, this.count - length))

    const written = Math.min(length, this.count - drop)
    if (drop > 0) {
      // Skip `drop` samples, crossfading from the audio before the skip into the audio after it.
      const fade = Math.min(FADE, written)
      for (let index = 0; index < written; index++) {
        const after = this.at(drop + index)
        if (index < fade) {
          const weight = (index + 1) / (fade + 1)
          output[index] = this.at(index) * (1 - weight) + after * weight
        } else output[index] = after
      }
      this.advance(drop + written)
    } else {
      for (let index = 0; index < written; index++) output[index] = this.at(index)
      this.advance(written)
    }

    if (written > 0 && this.gap) {
      // Resuming after an underrun: fade in rather than step up from silence.
      const fade = Math.min(FADE, written)
      for (let index = 0; index < fade; index++) output[index] *= (index + 1) / (fade + 1)
      this.gap = false
    }
    if (written < length) {
      // Ran dry: fade the tail out and fill with silence until more audio arrives.
      if (written > 0) {
        const fade = Math.min(FADE, written)
        for (let index = 0; index < fade; index++) output[written - fade + index] *= (fade - index - 1) / fade
      }
      output.fill(0, written)
      this.gap = true
    }
  }
}

if (typeof registerProcessor === "function") {
  class EmberPcmFeed extends AudioWorkletProcessor {
    constructor() {
      super()
      this.feed = new PcmFeed(sampleRate)
      this.port.onmessage = (event) => this.feed.push(new Float32Array(event.data))
    }

    process(_inputs, outputs) {
      const output = outputs[0] && outputs[0][0]
      if (!output) return true
      this.feed.render(output)
      for (let channel = 1; channel < outputs[0].length; channel++) outputs[0][channel].set(output)
      return true
    }
  }

  registerProcessor("ember-pcm-feed", EmberPcmFeed)
}
