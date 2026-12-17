/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Plays the per-app call audio that arrives over IPC (mono float32 frames posted to the port)
// into the audio graph. A short prebuffer absorbs IPC jitter; latency is capped by dropping the
// oldest audio, and an underrun outputs silence until the prebuffer refills.
class EmberPcmFeed extends AudioWorkletProcessor {
  constructor() {
    super()
    this.capacity = sampleRate
    this.ring = new Float32Array(this.capacity)
    this.read = 0
    this.count = 0
    this.playing = false
    this.prebuffer = Math.round(sampleRate * 0.06)
    this.maxLatency = Math.round(sampleRate * 0.3)
    this.port.onmessage = (event) => this.push(new Float32Array(event.data))
  }

  push(samples) {
    for (let index = 0; index < samples.length; index++) {
      if (this.count === this.capacity) {
        this.read = (this.read + 1) % this.capacity
        this.count--
      }
      this.ring[(this.read + this.count) % this.capacity] = samples[index]
      this.count++
    }
    if (this.count > this.maxLatency) {
      const drop = this.count - this.prebuffer
      this.read = (this.read + drop) % this.capacity
      this.count -= drop
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0] && outputs[0][0]
    if (!output) return true
    if (!this.playing && this.count >= this.prebuffer) this.playing = true
    let written = 0
    if (this.playing) {
      written = Math.min(output.length, this.count)
      for (let index = 0; index < written; index++) {
        output[index] = this.ring[this.read]
        this.read = (this.read + 1) % this.capacity
      }
      this.count -= written
      if (this.count === 0) this.playing = false
    }
    output.fill(0, written)
    for (let channel = 1; channel < outputs[0].length; channel++) outputs[0][channel].set(output)
    return true
  }
}

registerProcessor("ember-pcm-feed", EmberPcmFeed)
