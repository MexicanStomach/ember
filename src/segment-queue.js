// Live transcription segments waiting for the model, run one at a time in arrival order.
// Capture starts before the model has loaded, so segments can pile up; past `cap` the oldest
// waiting one is dropped (its push resolves false) so a slow or stuck model can't grow memory forever.
class SegmentQueue {
  constructor({ cap = Infinity, onDrop = () => {} } = {}) {
    this.cap = cap;
    this.onDrop = onDrop;
    this.pending = [];
    this.running = false;
    this.dropped = 0;
    this.idleWaiters = [];
  }

  // Segments waiting, not counting the one being transcribed.
  get length() {
    return this.pending.length;
  }

  // Resolves true once the job has run, false if it was dropped; rejects if the job throws.
  push(job) {
    return new Promise((resolve, reject) => {
      this.pending.push({ job, resolve, reject });
      while (this.pending.length > this.cap) {
        const oldest = this.pending.shift();
        this.dropped += 1;
        oldest.resolve(false);
        this.onDrop(this.dropped);
      }
      void this.#pump();
    });
  }

  // Resolves when nothing is waiting or running.
  idle() {
    if (!this.running && !this.pending.length) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async #pump() {
    if (this.running) return;
    this.running = true;
    while (this.pending.length) {
      const { job, resolve, reject } = this.pending.shift();
      try {
        await job();
        resolve(true);
      } catch (error) {
        reject(error);
      }
    }
    this.running = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

module.exports = { SegmentQueue };
