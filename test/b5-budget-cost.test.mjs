import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { usageSummary, validCostMicros } from '../src/usage-ledger.mjs'

function setupRun(t, { budget = { capMicros: 110, perAttemptMicros: 60 } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-b5-budget-cost-'))
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const manifest = normalizeManifest({
    specId: 'b5-budget-cost',
    tickets: [{ id: 'A', title: 'Task A' }],
    budget,
  })
  db.init({
    runId: 'r-cost',
    repo: { root: dir, commonDir: dir },
    ref: 'ref',
    baseSha: 'base',
    parentId: 'cap',
    policyHash: 'policy',
    manifest,
  })
  const a = db.claim('A', { baseSha: 'base', childId: 'child-A', path: join(dir, 'A'), branch: 'A' })
  assert.ok(a)
  return { file, db, a }
}

function insertRawObservations(file, a, observations) {
  const raw = new DatabaseSync(file)
  try {
    const stmt = raw.prepare('INSERT INTO worker_usage VALUES (?,?,?,?,?,?,?)')
    observations.forEach((json, i) => {
      stmt.run(a.childId, i + 1, 'A', a.attempt, a.lease, json, Date.now())
    })
  } finally {
    raw.close()
  }
}

test('validCostMicros accepts only non-negative safe integer cost.micros on non-null objects', () => {
  assert.equal(validCostMicros({ micros: 0 }), 0)
  assert.equal(validCostMicros({ micros: 2, priceVersion: 'v1' }), 2)
  assert.equal(validCostMicros({ micros: Number.MAX_SAFE_INTEGER }), Number.MAX_SAFE_INTEGER)

  for (const invalid of [
    undefined,
    null,
    0,
    2,
    '2',
    true,
    [],
    {},
    { priceVersion: 'v1' },
    { micros: null },
    { micros: undefined },
    { micros: -1 },
    { micros: -0.5 },
    { micros: 1.5 },
    { micros: NaN },
    { micros: Infinity },
    { micros: -Infinity },
    { micros: '2' },
    { micros: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.equal(validCostMicros(invalid), null, `expected null for ${String(invalid)}`)
  }
})

test('usageSummary distinguishes missingUsage from unpriced and treats invalid cost/micros as unpriced', () => {
  const validUsage = { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, reasoningTokens: null }
  const rows = [
    { usage: validUsage, cost: { micros: 2, priceVersion: 'v1' } },
    { usage: validUsage, cost: { micros: 0 } },
    { usage: validUsage }, // missing cost key (undefined)
    { usage: null, cost: null },
    { cost: { priceVersion: 'v1' } }, // missing usage key (undefined) + missing micros
    { usage: validUsage, cost: { micros: NaN } },
    { usage: validUsage, cost: { micros: Infinity } },
    { usage: validUsage, cost: { micros: -Infinity } },
    { usage: validUsage, cost: { micros: -3 } },
    { usage: validUsage, cost: { micros: 1.5 } },
    { usage: validUsage, cost: { micros: '4' } },
    { usage: validUsage, cost: { micros: Number.MAX_SAFE_INTEGER + 1 } },
  ]
  assert.deepEqual(usageSummary(rows), {
    state: 'partial',
    requests: 12,
    missingUsage: 2,
    unpriced: 10,
    pricedMicros: 2,
  })

  assert.deepEqual(usageSummary([{ usage: validUsage }]), {
    state: 'reported',
    requests: 1,
    missingUsage: 0,
    unpriced: 1,
    pricedMicros: null,
  })

  assert.deepEqual(usageSummary([{ usage: null, cost: { micros: 2 } }]), {
    state: 'unknown',
    requests: 1,
    missingUsage: 1,
    unpriced: 0,
    pricedMicros: 2,
  })
})

test('budgetStatus and usageSummary handle missing cost key and invalid micros without TypeError or NaN bypass', (t) => {
  const { file, db, a } = setupRun(t)
  const validUsage = { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, reasoningTokens: null }
  insertRawObservations(file, a, [
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage }), // missing cost key
    JSON.stringify({ provider: 'p', model: 'm', usage: null, cost: null }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { priceVersion: 'v1' } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: -5 } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: 1.5 } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: '2' } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: 9007199254740992 } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: 0 } }),
    JSON.stringify({ provider: 'p', model: 'm', usage: validUsage, cost: { micros: 2 } }),
  ])

  const status = db.budgetStatus()
  assert.equal(status.spentMicros, 2)
  assert.equal(status.reservedMicros, 58)
  assert.equal(status.overcommitted, false)
  assert.equal(status.blocked, true)
  assert.equal(status.reservations[0].observed, 2)
  assert.equal(status.reservations[0].unknown, 7)

  assert.deepEqual(db.usageSummary(), {
    state: 'partial',
    requests: 9,
    missingUsage: 1,
    unpriced: 7,
    pricedMicros: 2,
  })
})

test('budgetStatus with only missing micros does not produce NaN or bypass blocked', (t) => {
  const { file, db, a } = setupRun(t)
  insertRawObservations(file, a, [
    JSON.stringify({ provider: 'p', model: 'm', usage: null, cost: { priceVersion: 'v1' } }),
  ])

  const status = db.budgetStatus()
  assert.equal(status.spentMicros, 0)
  assert.equal(status.reservedMicros, 60)
  assert.equal(status.overcommitted, false)
  assert.equal(status.blocked, true)
  assert.equal(status.reservations[0].observed, 0)
  assert.equal(status.reservations[0].unknown, 1)
})

test('settleBudget(0) is blocked when valid cost coexists with missing/invalid cost rows', (t) => {
  const cases = [
    ['missing cost key', { provider: 'p', model: 'm', usage: null }],
    ['cost null', { provider: 'p', model: 'm', usage: null, cost: null }],
    ['missing micros', { provider: 'p', model: 'm', usage: null, cost: { priceVersion: 'v1' } }],
    ['negative micros', { provider: 'p', model: 'm', usage: null, cost: { micros: -5 } }],
    ['decimal micros', { provider: 'p', model: 'm', usage: null, cost: { micros: 1.5 } }],
    ['string micros', { provider: 'p', model: 'm', usage: null, cost: { micros: '3' } }],
    ['unsafe integer micros', { provider: 'p', model: 'm', usage: null, cost: { micros: 9007199254740992 } }],
  ]

  for (const [label, invalidObs] of cases) {
    const { file, db, a } = setupRun(t)
    insertRawObservations(file, a, [
      JSON.stringify({ provider: 'p', model: 'm', usage: null, cost: { micros: 2 } }),
      JSON.stringify(invalidObs),
    ])
    assert.ok(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'stopped' }))
    assert.throws(
      () => db.settleBudget('A', a.attempt, 0, `try zero with ${label}`),
      /below observed/,
      `settleBudget(0) must be rejected for ${label}`,
    )
    assert.throws(
      () => db.settleBudget('A', a.attempt, 1, `try one with ${label}`),
      /below observed/,
      `settleBudget(1) must be rejected for ${label}`,
    )
    const settled = db.settleBudget('A', a.attempt, 2, `exact verified for ${label}`)
    assert.equal(settled.spentMicros, 2)
    assert.equal(settled.reservedMicros, 0)
  }
})

test('settleBudget(0) succeeds when all rows are unpriced/unknown', (t) => {
  const { file, db, a } = setupRun(t)
  insertRawObservations(file, a, [
    JSON.stringify({ provider: 'p', model: 'm', usage: null }),
    JSON.stringify({ provider: 'p', model: 'm', usage: null, cost: null }),
    JSON.stringify({ provider: 'p', model: 'm', usage: null, cost: { priceVersion: 'v1' } }),
  ])
  assert.ok(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'stopped' }))
  const settled = db.settleBudget('A', a.attempt, 0, 'verified zero charge')
  assert.equal(settled.spentMicros, 0)
  assert.equal(settled.reservedMicros, 0)
  assert.equal(settled.unsettled, 0)
})

test('F12 x stop: stopWorker at launch_requested retains reservation and blocks requeueRejectedActivation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-b5-f12-stop-'))
  const db = new RunStore(join(dir, 'state.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.init({
    runId: 'r-cost',
    repo: { root: dir, commonDir: dir },
    ref: 'ref',
    baseSha: 'base',
    parentId: 'cap',
    policyHash: 'policy',
    manifest: normalizeManifest({
      specId: 'b5-f12-stop',
      tickets: [{ id: 'A', title: 'Task A' }],
      budget: { capMicros: 110, perAttemptMicros: 60 },
    }),
  })
  const a = db.claim('A', { baseSha: 'base', childId: 'child-A', path: join(dir, 'A'), branch: 'A', dispatchVersion: 1 })
  assert.ok(a)
  const identity = { runId: 'r-cost', ticketId: 'A', attempt: a.attempt, childId: a.childId, lease: a.lease }
  assert.ok(db.recordDispatch('A', identity, 'workspace_ready'))
  assert.ok(db.recordDispatch('A', identity, 'launch_requested'))
  assert.ok(db.stopWorker('A', a.lease))
  assert.equal(db.budgetStatus().reservedMicros, 60)
  assert.equal(db.budgetStatus().unsettled, 1)
  assert.equal(
    db.requeueRejectedActivation('A', identity, { code: 'ACTIVATION_LIMIT_REACHED', message: 'host full' }),
    false,
  )
  assert.equal(db.reconcileUnusedReservations(), 0)
  assert.equal(db.budgetStatus().reservedMicros, 60)
  assert.equal(db.budgetStatus().unsettled, 1)
})
