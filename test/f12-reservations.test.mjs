import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { Coordinator } from '../src/coordinator.mjs'
import { dispatchIdentity } from '../src/dispatch.mjs'
import * as git from '../src/git.mjs'
import { normalizeManifest, RunStore } from '../src/store.mjs'

const exec = promisify(execFile)
const syncGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const budget = { capMicros: 120, perAttemptMicros: 60 }

async function until(check, label = 'condition', timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(20)
  }
  throw new Error('Timed out waiting for ' + label)
}

async function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-f12-'))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  syncGit(cwd, 'init', '-q', '--initial-branch=main')
  syncGit(cwd, 'config', 'user.name', 'F12 test')
  syncGit(cwd, 'config', 'user.email', 'f12@test.invalid')
  syncGit(cwd, 'config', 'commit.gpgSign', 'false')
  writeFileSync(join(cwd, 'seed'), 'seed\n')
  syncGit(cwd, 'add', 'seed')
  syncGit(cwd, 'commit', '-qm', 'seed')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return { dir, cwd }
}

async function commitDone(job, content = 'done\n') {
  writeFileSync(join(job.cwd, 'work.txt'), content)
  await exec('git', ['add', 'work.txt'], { cwd: job.cwd })
  await exec(
    'git',
    ['commit', '-qm', `Done\n\nDAG-Run: ${job.runId}\nDAG-Ticket: ${job.ticketId}\nDAG-Attempt: ${job.attempt}\nDAG-Complete: yes`],
    { cwd: job.cwd },
  )
}

async function seedLedger(t, {
  phase = 'claimed',
  mode = 'active',
  legacy = false,
  withUsage = false,
  preReconciled = false,
  manualSettlement = null,
} = {}) {
  const { dir, cwd } = await makeRepo(t)
  const repo = await git.repoInfo(cwd)
  const runId = 'f12-seed'
  const parentId = 'captain'
  const ref = 'refs/heads/integration/' + runId
  const base = await git.initIntegration(repo, ref, 'main')
  const file = join(repo.commonDir, 'dsh-agent-teams', 'runs', runId, 'state.sqlite')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(join(dirname(file), 'initialized'), base)
  const db = new RunStore(file)
  db.init({
    runId,
    parentId,
    ref,
    repo,
    baseSha: base,
    manifest: normalizeManifest({
      specId: runId,
      baseRef: 'main',
      integration: { mode: 'each' },
      final_verification: { mode: 'skip', reason: 'budget reservation test' },
      budget,
      tickets: [{ id: 'A', title: 'Task A' }],
    }),
    policyHash: createHash('sha256').update(JSON.stringify([])).digest('hex'),
  })
  const row = db.claim('A', {
    baseSha: base,
    childId: 'child-a-1',
    path: join(dir, 'worker-a'),
    branch: 'ticket/' + runId + '/a',
    ...(!legacy && { dispatchVersion: 1 }),
  })
  const identity = dispatchIdentity(runId, row)
  if (phase !== 'claimed') {
    await git.prepareWorktree(repo, row.path, row.branch, base)
    assert.ok(db.recordDispatch('A', identity, 'workspace_ready'))
  }
  if (['launch_requested', 'acknowledged'].includes(phase)) {
    assert.ok(db.recordDispatch('A', identity, 'launch_requested'))
  }
  if (phase === 'acknowledged') {
    assert.ok(db.recordDispatch('A', identity, 'acknowledged', 'msg-1'))
  }
  if (withUsage) {
    assert.ok(db.recordUsage(identity, {
      seq: 1,
      outcome: 'assistant/message',
      provider: 'unpriced-provider',
      model: 'unpriced-model',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }))
  }
  if (preReconciled) {
    assert.ok(db.reconcileDispatch('A', identity, { outcome: 'not_started', message: 'Pre-fix reconciliation' }))
    // Simulate a pre-fix ledger where the reservation row survived reconciliation.
    const check = db.budgetStatus()
    if (check.reservations.length === 0) {
      db.close()
      const { DatabaseSync } = await import('node:sqlite')
      const raw = new DatabaseSync(file)
      try {
        raw.prepare('INSERT INTO budget_reservations VALUES (?,?,?,?,NULL,NULL,?,NULL)')
          .run(row.lease, 'A', row.attempt, budget.perAttemptMicros, Date.now())
      } finally {
        raw.close()
      }
      const reopened = new RunStore(file)
      if (manualSettlement) {
        reopened.settleBudget('A', row.attempt, manualSettlement.actualMicros, manualSettlement.reason)
      }
      if (mode !== 'active') reopened.setMode(mode)
      reopened.close()
      return { dir, cwd, repo, runId, parentId, ref, base, file, row, identity, query: { cwd, runId, parentId } }
    }
  }
  if (manualSettlement) {
    assert.ok(db.move('A', row.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'ended for settlement' }))
    db.settleBudget('A', row.attempt, manualSettlement.actualMicros, manualSettlement.reason)
  }
  if (mode !== 'active') db.setMode(mode)
  db.close()
  return { dir, cwd, repo, runId, parentId, ref, base, file, row, identity, query: { cwd, runId, parentId } }
}

test('F12: consecutive ACTIVATION_LIMIT_REACHED rejections (cap 120, perAttempt 60) release unused reservations and survive reopen', async (t) => {
  const { cwd } = await makeRepo(t)
  const q = { cwd, parentId: 'captain', runId: 'f12-cap-reject' }
  let rejections = 0
  const attempts = []
  const makeCoordinator = (rejectLimit) => new Coordinator({
    autoCleanup: false,
    requireApproval: false,
    launch: async (job) => {
      attempts.push(job.attempt)
      if (rejections < rejectLimit) {
        rejections++
        throw Object.assign(new Error('subagent limit reached'), { code: 'ACTIVATION_LIMIT_REACHED' })
      }
      await commitDone(job, `attempt-${job.attempt}\n`)
      return { messageId: 'ack-' + job.attempt, dispose: async () => {}, result: Promise.resolve({ ok: true }) }
    },
  })

  // 3 consecutive rejections exceed 120 / 60 = 2 attempts; would deadlock without reservation release.
  const co1 = makeCoordinator(2)
  t.after(async () => { await co1.close() })
  await co1.start({
    ...q,
    manifest: {
      spec_id: q.runId,
      base_ref: 'main',
      integration: { mode: 'each' },
      final_verification: { mode: 'skip', reason: 'budget test' },
      budget,
      tickets: [{ id: 'A', title: 'Task A' }],
    },
  })

  await until(async () => {
    const s = await co1.status(q)
    return rejections === 2 && s.tickets[0].status === 'PENDING' && s
  }, 'two capacity rejections')

  const afterTwo = await co1.status(q)
  assert.equal(afterTwo.budget.reservedMicros, 0)
  assert.equal(afterTwo.budget.spentMicros, 0)
  assert.equal(afterTwo.budget.unsettled, 0)
  assert.equal(afterTwo.budget.blocked, false)
  assert.deepEqual(afterTwo.budget.reservations, [])

  // Pause and reopen across a third rejection, then allow attempt 4 to succeed.
  await co1.pause(q)
  await co1.close()

  const co2 = makeCoordinator(3)
  t.after(async () => { await co2.close() })
  const pausedSnap = await co2.status(q)
  assert.equal(pausedSnap.budget.reservedMicros, 0)
  assert.equal(pausedSnap.budget.blocked, false)

  await co2.resume(q)
  const done = await until(async () => {
    const s = await co2.status(q)
    return s.complete && s
  }, 'completion after 3 consecutive capacity rejections', 20000)

  assert.deepEqual(attempts, [1, 2, 3, 4])
  assert.equal(done.tickets[0].attempt, 4)
  // Attempt 4 succeeded without usage telemetry -> its single 60 reservation MUST remain unsettled (never inferred zero).
  assert.equal(done.budget.reservedMicros, 60)
  assert.equal(done.budget.spentMicros, 0)
  assert.equal(done.budget.unsettled, 1)
  assert.equal(done.budget.reservations.length, 1)
  assert.equal(done.budget.reservations[0].attempt, 4)
  assert.equal(done.budget.reservations[0].actual, null)
})

test('F12: claimed and workspace_ready crash recoveries (cap 120, perAttempt 60) release unused reservations across reopens and repeated recovery', async (t) => {
  // Attempt 1 crashes in claimed phase, attempt 2 crashes in workspace_ready phase, attempt 3 completes.
  const f = await seedLedger(t, { phase: 'claimed', mode: 'paused' })

  // Recovery 1 (paused): recovers claimed -> PENDING and revokes attempt 1's unused reservation.
  const co1 = new Coordinator({ autoCleanup: false, requireApproval: false, launch: async () => { throw new Error('must not launch while paused') } })
  t.after(async () => { await co1.close() })
  const r1 = await co1.status(f.query)
  assert.equal(r1.tickets[0].status, 'PENDING')
  assert.equal(r1.tickets[0].dispatch.outcome, 'not_started')
  assert.equal(r1.budget.reservedMicros, 0)
  assert.equal(r1.budget.unsettled, 0)
  assert.equal(r1.budget.blocked, false)
  assert.deepEqual(r1.budget.reservations, [])
  await co1.close()

  // Repeat reopen/recovery while paused: completely idempotent.
  const coRepeat = new Coordinator({ autoCleanup: false, requireApproval: false, launch: async () => { throw new Error('must not launch while paused') } })
  t.after(async () => { await coRepeat.close() })
  const rRepeat = await coRepeat.status(f.query)
  assert.equal(rRepeat.tickets[0].status, 'PENDING')
  assert.equal(rRepeat.budget.reservedMicros, 0)
  assert.equal(rRepeat.budget.unsettled, 0)
  assert.equal(rRepeat.budget.blocked, false)
  await coRepeat.close()

  // Simulate attempt 2 reaching workspace_ready then crashing.
  const db = new RunStore(f.file)
  try {
    db.setMode('active')
    const row2 = db.claim('A', {
      baseSha: f.base,
      childId: 'child-a-2',
      path: f.row.path,
      branch: f.row.branch,
      dispatchVersion: 1,
    })
    assert.ok(row2)
    assert.equal(row2.attempt, 2)
    assert.equal(db.budgetStatus().reservedMicros, 60)
    await git.prepareWorktree(f.repo, row2.path, row2.branch, f.base)
    assert.ok(db.recordDispatch('A', dispatchIdentity(f.runId, row2), 'workspace_ready'))
  } finally {
    db.close()
  }

  // Reopen active coordinator: recovers workspace_ready (attempt 2), releases reservation 2, launches attempt 3.
  let launches = 0
  const co2 = new Coordinator({
    autoCleanup: false,
    requireApproval: false,
    launch: async (job) => {
      launches++
      assert.equal(job.attempt, 3)
      await commitDone(job, 'attempt-3\n')
      return { messageId: 'ack-3', dispose: async () => {}, result: Promise.resolve({ ok: true }) }
    },
  })
  t.after(async () => { await co2.close() })
  const done = await until(async () => {
    const s = await co2.status(f.query)
    return s.complete && s
  }, 'completion after claimed + workspace_ready recoveries')

  assert.equal(launches, 1)
  assert.equal(done.tickets[0].attempt, 3)
  assert.equal(done.budget.reservedMicros, 60)
  assert.equal(done.budget.unsettled, 1)
  assert.equal(done.budget.reservations.length, 1)
  assert.equal(done.budget.reservations[0].attempt, 3)
  assert.equal(done.budget.reservations[0].actual, null)
})

test('F12: repeated recovery heals leftover unsettled reservation for already-reconciled not_started attempt without overwriting manual settlement', async (t) => {
  const leftover = await seedLedger(t, { phase: 'workspace_ready', mode: 'paused', preReconciled: true })
  const noopLaunch = async () => { throw new Error('must not launch') }
  const co1 = new Coordinator({ autoCleanup: false, requireApproval: false, launch: noopLaunch })
  t.after(async () => { await co1.close() })
  const s1 = await co1.status(leftover.query)
  assert.equal(s1.budget.reservedMicros, 0)
  assert.equal(s1.budget.unsettled, 0)
  assert.equal(s1.budget.blocked, false)
  await co1.close()

  // Manual settlement on a pre-reconciled attempt must NEVER be deleted or overwritten on reopen.
  const settled = await seedLedger(t, {
    phase: 'workspace_ready',
    mode: 'paused',
    preReconciled: true,
    manualSettlement: { actualMicros: 15, reason: 'manual audit settlement' },
  })
  const co2 = new Coordinator({ autoCleanup: false, requireApproval: false, launch: noopLaunch })
  t.after(async () => { await co2.close() })
  const s2 = await co2.status(settled.query)
  assert.equal(s2.budget.spentMicros, 15)
  assert.equal(s2.budget.reservedMicros, 0)
  assert.equal(s2.budget.unsettled, 0)
  assert.equal(s2.budget.reservations.length, 1)
  assert.equal(s2.budget.reservations[0].actual, 15)
  assert.equal(s2.budget.reservations[0].reason, 'manual audit settlement')
})

test('F12 controls: uncertain launch_requested, acknowledged, legacy, and usage-observed attempts retain reservations', async (t) => {
  const noopLaunch = async () => { throw new Error('must not launch') }
  // 1. launch_requested crash recovery -> uncertain -> retain reservation
  for (const phase of ['launch_requested', 'acknowledged']) {
    const f = await seedLedger(t, { phase })
    const co = new Coordinator({ autoCleanup: false, requireApproval: false, canRetry: async () => false, launch: noopLaunch })
    t.after(async () => { await co.close() })
    const s = await co.status(f.query)
    assert.equal(s.tickets[0].status, 'NEEDS_ATTENTION', phase)
    assert.equal(s.tickets[0].dispatch.outcome, 'uncertain', phase)
    assert.equal(s.budget.reservedMicros, 60, phase + ' must retain reservation')
    assert.equal(s.budget.spentMicros, 0, phase + ' must not infer zero')
    assert.equal(s.budget.unsettled, 1, phase)
    assert.equal(s.budget.reservations[0].actual, null, phase)
  }

  // 2. legacy claim (no dispatchVersion: 1) -> retain reservation
  const legacy = await seedLedger(t, { phase: 'claimed', legacy: true })
  const coLegacy = new Coordinator({ autoCleanup: false, requireApproval: false, launch: noopLaunch })
  t.after(async () => { await coLegacy.close() })
  const sLegacy = await coLegacy.status(legacy.query)
  assert.equal(sLegacy.tickets[0].status, 'NEEDS_ATTENTION')
  assert.equal(sLegacy.budget.reservedMicros, 60)
  assert.equal(sLegacy.budget.unsettled, 1)

  // 3. claimed/workspace_ready with unexpected recorded usage (even unpriced cost=null) -> retain reservation
  const used = await seedLedger(t, { phase: 'workspace_ready', mode: 'paused', withUsage: true })
  const coUsed = new Coordinator({ autoCleanup: false, requireApproval: false, launch: noopLaunch })
  t.after(async () => { await coUsed.close() })
  const sUsed = await coUsed.status(used.query)
  assert.equal(sUsed.budget.reservedMicros, 60)
  assert.equal(sUsed.budget.unsettled, 1)
  assert.equal(sUsed.budget.reservations[0].unknown, 1)
  assert.equal(sUsed.budget.reservations[0].actual, null)
})

test('F12 controls: non-capacity launch error, missing usage, unpriced usage, and usage-before-capacity-error retain reservations', async (t) => {
  // 1. Non-capacity launch error (uncertain activation result) retains reservation
  {
    const { cwd } = await makeRepo(t)
    const q = { cwd, parentId: 'captain', runId: 'f12-uncertain-err' }
    const co = new Coordinator({
      autoCleanup: false,
      requireApproval: false,
      launch: async () => { throw new Error('ambiguous transport drop') },
    })
    t.after(async () => { await co.close() })
    await co.start({
      ...q,
      manifest: {
        spec_id: q.runId,
        base_ref: 'main',
        integration: { mode: 'each' },
        final_verification: { mode: 'skip', reason: 'budget test' },
        budget,
        tickets: [{ id: 'A', title: 'Task A' }],
      },
    })
    const failed = await until(async () => {
      const s = await co.status(q)
      return s.tickets[0].status === 'NEEDS_ATTENTION' && s
    }, 'ambiguous launch error')
    assert.equal(failed.budget.reservedMicros, 60)
    assert.equal(failed.budget.unsettled, 1)
    assert.equal(failed.budget.reservations[0].actual, null)
  }

  // 2. Adapter records unpriced usage before throwing ACTIVATION_LIMIT_REACHED -> reservation MUST be retained
  {
    const { cwd } = await makeRepo(t)
    const q = { cwd, parentId: 'captain', runId: 'f12-usage-before-cap' }
    let called = 0
    const co = new Coordinator({
      autoCleanup: false,
      requireApproval: false,
      launch: async (job) => {
        called++
        if (called === 1) {
          job.onUsage({
            seq: 1,
            outcome: 'assistant/message',
            provider: 'unpriced',
            model: 'm',
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          })
          throw Object.assign(new Error('late capacity error'), { code: 'ACTIVATION_LIMIT_REACHED' })
        }
        await commitDone(job)
        return { messageId: 'ack-2', dispose: async () => {}, result: Promise.resolve({ ok: true }) }
      },
    })
    t.after(async () => { await co.close() })
    await co.start({
      ...q,
      manifest: {
        spec_id: q.runId,
        base_ref: 'main',
        integration: { mode: 'each' },
        final_verification: { mode: 'skip', reason: 'budget test' },
        budget,
        tickets: [{ id: 'A', title: 'Task A' }],
      },
    })
    const done = await until(async () => {
      const s = await co.status(q)
      return s.complete && s
    }, 'attempt 2 completion with attempt 1 reservation retained', 15000)
    assert.equal(called, 2)
    // Both attempt 1 (had unpriced usage!) and attempt 2 (missing usage) retain their 60 reservations = 120 total.
    assert.equal(done.budget.reservedMicros, 120)
    assert.equal(done.budget.unsettled, 2)
    assert.equal(done.budget.blocked, true)
    assert.equal(done.budget.reservations[0].unknown, 1)
    assert.equal(done.budget.reservations[0].actual, null)
  }

  // 3. Direct store guards: requeueRejectedActivation only accepts launch_requested + ACTIVATION_LIMIT_REACHED and is idempotent
  {
    const f = await seedLedger(t, { phase: 'acknowledged' })
    const db = new RunStore(f.file)
    try {
      assert.equal(
        db.requeueRejectedActivation('A', f.identity, { code: 'ACTIVATION_LIMIT_REACHED', message: 'too late' }),
        false,
      )
      assert.equal(db.budgetStatus().reservedMicros, 60)
    } finally {
      db.close()
    }
  }
  {
    const f = await seedLedger(t, { phase: 'launch_requested' })
    const db = new RunStore(f.file)
    try {
      assert.throws(
        () => db.requeueRejectedActivation('A', f.identity, { code: 'UNKNOWN', message: 'bad code' }),
        /unsupported activation rejection code/,
      )
      assert.equal(
        db.reconcileDispatch('A', f.identity, { outcome: 'not_started', message: 'must fail at launch_requested' }),
        false,
      )
      assert.equal(db.budgetStatus().reservedMicros, 60)
      assert.equal(
        db.requeueRejectedActivation('A', f.identity, { code: 'ACTIVATION_LIMIT_REACHED', message: 'host full' }),
        true,
      )
      assert.equal(db.budgetStatus().reservedMicros, 0)
      assert.equal(db.budgetStatus().unsettled, 0)
      // Idempotent replay returns false and leaves budget unchanged
      assert.equal(
        db.requeueRejectedActivation('A', f.identity, { code: 'ACTIVATION_LIMIT_REACHED', message: 'host full' }),
        false,
      )
      assert.equal(db.budgetStatus().reservedMicros, 0)
    } finally {
      db.close()
    }
  }

  // 4. An acknowledged worker whose result rejects with ACTIVATION_LIMIT_REACHED (e.g. child subagent limit)
  //    MUST NOT be treated as an unstarted activation rejection and MUST retain its reservation.
  {
    const { cwd } = await makeRepo(t)
    const q = { cwd, parentId: 'captain', runId: 'f12-post-ack-cap' }
    const co = new Coordinator({
      autoCleanup: false,
      requireApproval: false,
      launch: async () => ({
        messageId: 'ack-live',
        dispose: async () => {},
        result: Promise.reject(Object.assign(new Error('child subagent limit'), { code: 'ACTIVATION_LIMIT_REACHED' })),
      }),
    })
    t.after(async () => { await co.close() })
    await co.start({
      ...q,
      manifest: {
        spec_id: q.runId,
        base_ref: 'main',
        integration: { mode: 'each' },
        final_verification: { mode: 'skip', reason: 'budget test' },
        budget,
        tickets: [{ id: 'A', title: 'Task A' }],
      },
    })
    const failed = await until(async () => {
      const s = await co.status(q)
      return s.tickets[0].status === 'NEEDS_ATTENTION' && s
    }, 'post-ack capacity error')
    assert.equal(failed.tickets[0].dispatch.phase, 'acknowledged')
    assert.equal(failed.budget.reservedMicros, 60)
    assert.equal(failed.budget.unsettled, 1)
    assert.equal(failed.budget.reservations[0].actual, null)
  }
})

test('F12: manual settlement on ticket A (60 of 120) stays intact while ticket B recovers from repeated capacity rejections', async (t) => {
  const { cwd } = await makeRepo(t)
  const q = { cwd, parentId: 'captain', runId: 'f12-settled-plus-backoff' }
  let bRejections = 0
  const co = new Coordinator({
    autoCleanup: false,
    requireApproval: false,
    launch: async (job) => {
      if (job.ticketId === 'B' && bRejections < 2) {
        bRejections++
        throw Object.assign(new Error('host full'), { code: 'ACTIVATION_LIMIT_REACHED' })
      }
      await commitDone(job, `${job.ticketId}-${job.attempt}\n`)
      return { messageId: `${job.ticketId}-${job.attempt}`, dispose: async () => {}, result: Promise.resolve({ ok: true }) }
    },
  })
  t.after(async () => { await co.close() })
  await co.start({
    ...q,
    manifest: {
      spec_id: q.runId,
      base_ref: 'main',
      integration: { mode: 'each' },
      final_verification: { mode: 'skip', reason: 'budget test' },
      budget,
      tickets: [
        { id: 'A', title: 'Task A' },
        { id: 'B', title: 'Task B', depends_on: ['A'] },
      ],
    },
  })
  await until(async () => {
    const s = await co.status(q)
    return s.tickets.find((x) => x.id === 'A').status === 'INTEGRATED' && bRejections >= 1
  }, 'A integrated and B hit capacity')
  await co.budget_settle({ ...q, id: 'A', attempt: 1, actualMicros: 60, reason: 'verified invoice A' })
  const done = await until(async () => {
    const s = await co.status(q)
    return s.complete && s
  }, 'B completes after 2 capacity rejections within remaining 60 budget', 20000)
  assert.equal(bRejections, 2)
  assert.equal(done.budget.spentMicros, 60)
  assert.equal(done.budget.reservedMicros, 60)
  assert.equal(done.budget.unsettled, 1)
  assert.equal(done.budget.reservations.length, 2)
  const resA = done.budget.reservations.find((r) => r.ticketId === 'A')
  const resB = done.budget.reservations.find((r) => r.ticketId === 'B')
  assert.equal(resA.actual, 60)
  assert.equal(resA.reason, 'verified invoice A')
  assert.equal(resB.attempt, 3)
  assert.equal(resB.actual, null)
})
