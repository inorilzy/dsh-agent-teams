import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CheckPool } from '../src/check-pool.mjs'

test('global pool is FIFO, removes cancelled waiters, and releases capacity after failure', async () => {
  const pool = new CheckPool(1)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const seen = []
  const first = pool.run(() => { seen.push('run A'); return gate })
  const ctrl = new AbortController()
  const cancelled = pool.run(() => { seen.push('must not start') }, { signal: ctrl.signal })
  const third = pool.run(() => { seen.push('run B'); throw Error('failed') })
  const fourth = pool.run(() => { seen.push('run C') })
  ctrl.abort(new Error('cancelled in queue'))
  await assert.rejects(cancelled,/cancelled in queue/)
  assert.deepEqual(pool.snapshot(), { limit: 1, active: 1, queued: 2 })
  release()
  await first
  await assert.rejects(third,/failed/)
  await fourth
  assert.deepEqual(seen,['run A','run B','run C'])
  assert.deepEqual(pool.snapshot(), { limit: 1, active: 0, queued: 0 })
})

test('a running command retains its slot until its abort actually settles', async () => {
  const pool = new CheckPool(1)
  const ctrl = new AbortController()
  let done
  const first = pool.run(() => new Promise(resolve => { done = resolve }), { signal:ctrl.signal })
  await Promise.resolve()
  let started = false
  const second = pool.run(() => { started = true })
  ctrl.abort()
  assert.equal(started,false)
  assert.equal(pool.snapshot().active,1)
  done()
  await first
  await second
  assert.equal(started,true)
})
