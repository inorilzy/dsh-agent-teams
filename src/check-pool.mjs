export class CheckPool {
  #limit
  #active = 0
  #queue = []

  constructor(limit) { this.setLimit(limit) }

  setLimit(limit) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32)
      throw new RangeError('maxConcurrentChecks must be 1..32')
    this.#limit = limit
    this.#drain()
  }

  snapshot() {
    return { limit: this.#limit, active: this.#active, queued: this.#queue.length }
  }

  #drain() {
    while (this.#active < this.#limit && this.#queue.length) {
      const entry = this.#queue.shift()
      entry.signal?.removeEventListener('abort', entry.abort)
      if (entry.signal?.aborted) {
        entry.reject(entry.signal.reason)
        continue
      }
      this.#active++
      entry.resolve()
    }
  }

  async run(work, { signal, onQueue, onStart } = {}) {
    signal?.throwIfAborted()
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, abort: () => {
        const index = this.#queue.indexOf(entry)
        if (index !== -1) this.#queue.splice(index, 1)
        signal.removeEventListener('abort', entry.abort)
        reject(signal.reason)
      } }
      if (this.#active >= this.#limit || this.#queue.length) onQueue?.()
      this.#queue.push(entry)
      signal?.addEventListener('abort', entry.abort, { once: true })
      this.#drain()
    })
    try {
      signal?.throwIfAborted()
      onStart?.()
      return await work()
    } finally {
      this.#active--
      this.#drain()
    }
  }
}
