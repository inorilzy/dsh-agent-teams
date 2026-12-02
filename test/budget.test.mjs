import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest } from '../src/store.mjs'

test('budget claims are atomic; unsettled reservations survive restart but do not block publishing', t => {
  const p = mkdtempSync(join(tmpdir(), 'dsh-budget-'))
  const file = join(p, 'state.sqlite')
  const first = new RunStore(file), second = new RunStore(file)
  t.after(() => { first.close(); second.close(); rmSync(p, { recursive: true, force: true }) })
  const manifest = normalizeManifest({ specId: 'budget', tickets: ['A','B','C'].map(id => ({ id, title: id })),
    budget: { capMicros: 110, perAttemptMicros: 60 },
    usage_prices: { version: 'v1', routes: [{ provider: 'p', model: 'm', inputTokens: 1000000,
      outputTokens: 1000000, cacheReadTokens: 0, cacheWriteTokens: 0 }] } })
  first.init({ runId: 'r', repo: { root: p, commonDir: p }, ref: 'ref', baseSha: 'base',
    parentId: 'cap', policyHash: 'policy', manifest })
  const claim = (db, id, baseSha = 'base') => db.claim(id, { baseSha, childId: 'child-' + id, path: join(p,id), branch: id })
  const a = claim(first, 'A')
  assert.ok(a)
  assert.equal(claim(second, 'B'), null)
  assert.equal(second.budgetStatus().reservedMicros, 60)
  assert.throws(() => second.settleBudget('A', 1, 0, 'unverified'), /running/)
  const usage = (seq, tokens) => second.recordUsage({ runId: 'r', ticketId: 'A', childId: a.childId, lease: a.lease, attempt: a.attempt },
    { seq, outcome: 'assistant/message', provider: 'p', model: 'm', usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens } })
  usage(1, 25)
  assert.ok(first.submitReceipt('A', a.lease, { attempt: 1, childId: a.childId, sourceSha: 'source', message: 'submitted' }))
  assert.ok(first.intent('A', a.lease, { oldTip: 'base', sourceSha: 'source', candidateSha: 'landed' }))
  assert.ok(first.finish('A', a.lease, 'landed'))
  const reopen = new RunStore(file)
  try {
    assert.equal(reopen.budgetStatus().reservedMicros, 35)
    assert.equal(claim(reopen, 'B', 'landed'), null)
    assert.throws(() => reopen.settleBudget('A', 1, 20, 'too low'), /below observed/)
    assert.equal(reopen.settleBudget('A', 1, 25, 'verified fixture charge').blocked, false)
    assert.ok(claim(reopen, 'B', 'landed'))
    usage(2, 30)
    assert.equal(reopen.budgetStatus().spentMicros, 55)
    assert.equal(reopen.budgetStatus().overcommitted, true)
    assert.equal(claim(reopen, 'C', 'landed'), null)
  } finally { reopen.close() }
})
