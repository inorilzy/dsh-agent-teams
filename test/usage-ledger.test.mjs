import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { UsageStream, estimate, normalizeUsage, usageSummary } from '../src/usage-ledger.mjs'

test('settles exact host request once, with the frozen route and with late usage after detach', () => {
  const bridge = new UsageStream(), events = []
  const agent = { id: 'fake-child', model: { current: () => ({ provider: 'p', model: 'current' }) } }
  const frame = (type, extra) => bridge.observe(agent, { type, attemptId: 'a', ...extra })
  bridge.register(agent.id, data => events.push(data))
  bridge.select(agent, 1, 1, { provider: 'p', model: 'primary-before-fallback' })
  frame('start', { turn: 1, step: 1 })
  frame('chunk', { index: 7, chunk: { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } } })
  frame('chunk', { index: 6, chunk: { type: 'usage', usage: { inputTokens: 99, outputTokens: 9 } } })
  bridge.unregister(agent.id)
  const end = { outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 77 } }
  frame('end', end)
  frame('end', end)
  assert.equal(events.length, 1)
  assert.equal(events[0].model, 'primary-before-fallback')
  assert.equal(events[0].usage.inputTokens, 4)
})

test('pricing is pinned and never assumes unknown cache counts are zero', () => {
  const price = { version: 'v1', routes: [{ provider: 'p', model: 'm', inputTokens: 1000000, outputTokens: 2000000, cacheReadTokens: 1, cacheWriteTokens: 0 }] }
  const row = { provider: 'p', model: 'm', usage: normalizeUsage({ inputTokens: 4, outputTokens: 2, reasoningTokens: 1 }) }
  assert.equal(estimate(row, price), null)
  row.usage.totalTokens = 6
  assert.deepEqual(estimate(row, price), { micros: 8, priceVersion: 'v1' })
  assert.equal(estimate({ ...row, model: 'fallback' }, price), null)
  assert.equal(usageSummary([]).pricedMicros, null)
})

test('ledger deduplicates session settlements and accepts late usage for the historical lease only', t => {
  const path = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  const db = new RunStore(join(path, 'state.sqlite'))
  try {
    db.init({ runId: 'usage', repo: { root: path, commonDir: path }, ref: 'ref', baseSha: 'base',
      parentId: 'cap', policyHash: 'policy',
      manifest: normalizeManifest({ specId: 'usage', tickets: [{ id: 'A', title: 'A' }] }) })
    const worker = db.claim('A', { baseSha: 'base', path, branch: 'branch', childId: 'child' })
    const { attempt, childId, lease } = worker
    const identity = { runId: 'usage', ticketId: 'A', attempt, childId, lease }
    assert.ok(db.move('A', lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'stopped' }))
    const event = { seq: 1, outcome: 'assistant/attempt', provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 0 } }
    assert.equal(db.recordUsage({ ...identity, lease: 'wrong' }, event), false)
    assert.equal(db.recordUsage(identity, event), true)
    assert.equal(db.recordUsage(identity, event), false)
    db.recordUsage(identity, { ...event, seq: 2, usage: null })
    assert.equal(db.usageSummary().state, 'partial')
    assert.equal(db.usageSummary().unpriced, 2)
    assert.equal(db.usageSummary().pricedMicros, null)
    assert.equal(db.get('A').status, 'NEEDS_ATTENTION')
  } finally { db.close() }
})


test('a 33rd in-flight request evicts the oldest hanging attempt instead of dropping later usage', () => {
  const bridge = new UsageStream(), events = []
  const agent = { id: 'child', model: { current: () => ({ provider: 'p', model: 'm' }) } }
  bridge.register(agent.id, (data) => events.push(data))
  const start = (id, step) => bridge.observe(agent, { type: 'start', attemptId: id, turn: 1, step })
  const end = (id, seq) => bridge.observe(agent, {
    type: 'end', attemptId: id,
    outcome: { kind: 'committed', eventType: 'assistant/attempt', seq },
  })
  for (let i = 0; i < 32; i++) start('hang-' + i, i + 1)
  start('fresh', 33)
  end('fresh', 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].seq, 1)
  end('hang-0', 2)
  assert.equal(events.length, 1, 'evicted oldest attempt no longer settles')
  end('hang-1', 3)
  assert.equal(events.length, 2)
  assert.equal(events[1].seq, 3)
})
