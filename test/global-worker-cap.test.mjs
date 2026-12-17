import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { manifestReplayKey } from '../src/spec-snapshot.mjs'
import { RunStore, effectiveWorkerLimit, normalizeManifest, readWorkerLimit } from '../src/store.mjs'

const exec = promisify(execFile)
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const timeScale = process.platform === 'win32' ? 3 : 1
const limit = (ms) => ms * timeScale

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, env })).stdout.trim()
}

function gate() {
  let release
  const wait = new Promise((r) => {
    release = r
  })
  return { wait, release }
}

function waitOrAbort(h, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    h.wait.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(!signal.aborted)
    })
  })
}

async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-cap-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, cwd }
}

async function commit(job) {
  await writeFile(join(job.cwd, job.ticketId + '.txt'), job.ticketId + '\n')
  await git(job.cwd, 'add', '--', job.ticketId + '.txt')
  const trailers = [
    'DAG-Run: ' + job.runId,
    'DAG-Ticket: ' + job.ticketId,
    'DAG-Attempt: ' + job.attempt,
    'DAG-Complete: yes',
  ].join('\n')
  await git(job.cwd, 'commit', '-qm', 'Deliver ' + job.ticketId, '-m', trailers)
}

async function until(check, label, ms = 60000) {
  const deadline = Date.now() + limit(ms)
  while (Date.now() < deadline) {
    const v = await check()
    if (v) return v
    await sleep(30)
  }
  throw new Error('Timeout: ' + label)
}

const tickets = (count, prefix = 'T') =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, title: `${prefix}${i + 1}` }))

function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-cap-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'run.sqlite')
}

test('store: omitted max_workers stays distinct from explicit 16, helpers and claim honor optional and historical limits', (t) => {
  const omitted = normalizeManifest({ spec_id: 'cap', tickets: tickets(18) })
  const explicit16 = normalizeManifest({ spec_id: 'cap', max_workers: 16, tickets: tickets(18) })
  const explicit24 = normalizeManifest({ spec_id: 'cap', maxWorkers: 24, tickets: tickets(18) })
  assert.equal(Object.hasOwn(omitted, 'maxWorkers'), false)
  assert.equal(omitted.maxWorkers, undefined)
  assert.equal(explicit16.maxWorkers, 16)
  assert.equal(explicit24.maxWorkers, 24)
  assert.notEqual(manifestReplayKey(omitted), manifestReplayKey(explicit16))
  assert.deepEqual(normalizeManifest(omitted), omitted)
  assert.deepEqual(normalizeManifest(explicit16), explicit16)
  for (const bad of [0, 33, -1, 2.5, NaN, null, '16', '']) {
    assert.throws(() => normalizeManifest({ spec_id: 'cap', max_workers: bad, tickets: tickets(1) }), /1 and 32/)
    assert.throws(() => normalizeManifest({ spec_id: 'cap', maxWorkers: bad, tickets: tickets(1) }), /1 and 32/)
  }

  assert.equal(effectiveWorkerLimit(null, 16), 16)
  assert.equal(effectiveWorkerLimit(undefined, 24), 24)
  assert.equal(effectiveWorkerLimit(null, 4), 4)
  assert.equal(effectiveWorkerLimit(16, 24), 16)
  assert.equal(effectiveWorkerLimit(24, 16), 16)
  assert.equal(effectiveWorkerLimit(4, 16), 4)
  assert.equal(effectiveWorkerLimit(null, null), null)
  assert.equal(effectiveWorkerLimit(undefined, undefined), null)
  assert.equal(effectiveWorkerLimit(4, null), 4)

  // Omitted per-run limit: workerLimit() is null, claim() can exceed 16 when caller cap allows,
  // and caller maxWorkers bounds transactional claim.
  const openFile = tempDb(t)
  const openDb = new RunStore(openFile)
  try {
    openDb.init({
      runId: 'open',
      repo: { root: '/work', commonDir: '/work/.git' },
      ref: 'refs/heads/integration/open',
      baseSha: 'start',
      parentId: 'captain',
      policyHash: 'h',
      manifest: omitted,
    })
    assert.equal(openDb.workerLimit(), null)
    for (let i = 1; i <= 18; i++) {
      const id = 'T' + i
      const row = openDb.claim(id, { baseSha: 'start', childId: 'c-' + i, path: '/w/' + i, branch: 'b/' + i })
      assert.ok(row, 'omitted limit allows claiming ticket #' + i)
    }
    assert.throws(
      () => openDb.claim('T1', { baseSha: 'start', childId: 'c-bad', path: '/w/bad', branch: 'b/bad', maxWorkers: 0 }),
      /1 and 32/,
    )
  } finally {
    openDb.close()
  }

  const cappedFile = tempDb(t)
  const cappedDb = new RunStore(cappedFile)
  try {
    cappedDb.init({
      runId: 'capped',
      repo: { root: '/work', commonDir: '/work/.git' },
      ref: 'refs/heads/integration/capped',
      baseSha: 'start',
      parentId: 'captain',
      policyHash: 'h',
      manifest: omitted,
    })
    assert.ok(cappedDb.claim('T1', { baseSha: 'start', childId: 'c-1', path: '/w/1', branch: 'b/1', maxWorkers: 2 }))
    assert.ok(cappedDb.claim('T2', { baseSha: 'start', childId: 'c-2', path: '/w/2', branch: 'b/2', maxWorkers: 2 }))
    assert.equal(
      cappedDb.claim('T3', { baseSha: 'start', childId: 'c-3', path: '/w/3', branch: 'b/3', maxWorkers: 2 }),
      null,
      'caller effective maxWorkers caps claim inside SQLite transaction',
    )
  } finally {
    cappedDb.close()
  }

  // Historical explicit 16 and approval override stay enforced even if caller passes a higher global cap.
  const histFile = tempDb(t)
  const histDb = new RunStore(histFile)
  try {
    histDb.init({
      runId: 'hist',
      repo: { root: '/work', commonDir: '/work/.git' },
      ref: 'refs/heads/integration/hist',
      baseSha: 'start',
      parentId: 'captain',
      policyHash: 'h',
      manifest: explicit16,
      mode: 'staged',
    })
    assert.equal(histDb.workerLimit(), 16)
    assert.equal(histDb.approve(explicit16.tickets, { maxWorkers: 2 }), true)
    assert.equal(histDb.workerLimit(), 2)
    assert.ok(histDb.claim('T1', { baseSha: 'start', childId: 'c-1', path: '/w/1', branch: 'b/1', maxWorkers: 24 }))
    assert.ok(histDb.claim('T2', { baseSha: 'start', childId: 'c-2', path: '/w/2', branch: 'b/2', maxWorkers: 24 }))
    assert.equal(
      histDb.claim('T3', { baseSha: 'start', childId: 'c-3', path: '/w/3', branch: 'b/3', maxWorkers: 24 }),
      null,
      'persisted approval limit cannot be relaxed by caller maxWorkers',
    )
  } finally {
    histDb.close()
  }
  const ro = new DatabaseSync(histFile, { readOnly: true })
  try {
    assert.equal(readWorkerLimit(ro, 16), 2)
    assert.equal(readWorkerLimit(ro), 2)
  } finally {
    ro.close()
  }
})

test('global 16 dispatches 8/16/16 for 8/16/17 ready tickets and backfills the 17th on release', { timeout: limit(180000) }, async (t) => {
  const { cwd } = await repo(t)
  let active = 0
  let peak = 0
  const holds = new Map()
  const started = new Map()
  const co = new Coordinator({
    maxWorkers: 16,
    autoCleanup: false,
    launch: async (job) => {
      active++
      peak = Math.max(peak, active)
      if (!started.has(job.runId)) started.set(job.runId, [])
      started.get(job.runId).push(job.ticketId)
      const h = gate()
      holds.set(job.runId + ':' + job.ticketId, h)
      return {
        dispose: async () => {},
        result: (async () => {
          try {
            if (!(await waitOrAbort(h, job.signal))) return { ok: false, message: 'cancelled' }
            await commit(job)
            return { ok: true }
          } finally {
            active--
          }
        })(),
      }
    },
  })
  try {
    // 8 ready (< 16) -> dispatches exactly 8
    const q8 = { cwd, parentId: 'captain', runId: 'cap-8' }
    const s8 = await co.start({ ...q8, manifest: { spec_id: 'cap-8', tickets: tickets(8, 'E') } })
    assert.equal(s8.maxWorkers, 16)
    assert.equal(s8.rawMaxWorkers, null)
    await until(() => (started.get('cap-8')?.length ?? 0) === 8, '8 ready dispatch 8')
    assert.equal(active, 8)
    await co.cancel(q8)
    await until(() => active === 0 && co.activeCount === 0, 'cap-8 slots released')

    // 16 ready (== 16) -> dispatches all 16 concurrently
    peak = 0
    const q16 = { cwd, parentId: 'captain', runId: 'cap-16' }
    await co.start({ ...q16, manifest: { spec_id: 'cap-16', tickets: tickets(16, 'S') } })
    await until(() => (started.get('cap-16')?.length ?? 0) === 16, '16 ready dispatch 16')
    assert.equal(active, 16)
    assert.equal(peak, 16)
    await co.cancel(q16)
    await until(() => active === 0 && co.activeCount === 0, 'cap-16 slots released')

    // 17 ready (> 16) -> dispatches 16 first, 17th waits and backfills when one slot frees
    peak = 0
    const q17 = { cwd, parentId: 'captain', runId: 'cap-17' }
    await co.start({ ...q17, manifest: { spec_id: 'cap-17', tickets: tickets(17, 'O') } })
    await until(() => (started.get('cap-17')?.length ?? 0) === 16, '17 ready dispatch 16 first')
    await sleep(150)
    assert.equal(started.get('cap-17').length, 16)
    assert.equal(active, 16)
    assert.equal(peak, 16)
    assert.equal((await co.status(q17)).tickets.filter((r) => r.status === 'PENDING').length, 1)

    // Release 1 worker -> commits & integrates, 17th backfills without exceeding 16
    const firstId = started.get('cap-17')[0]
    holds.get('cap-17:' + firstId).release()
    await until(() => started.get('cap-17').length === 17, '17th backfills once a slot frees')
    await until(
      async () => (await co.status(q17)).tickets.find((r) => r.id === firstId)?.status === 'INTEGRATED',
      'released worker integrates cleanly',
    )
    assert.equal(peak, 16, 'peak concurrency never exceeds global 16')
    await co.cancel(q17)
    await until(() => active === 0 && co.activeCount === 0, 'cap-17 slots released')
  } finally {
    for (const h of holds.values()) h.release()
    await co.close()
  }
})

test('non-16 global cap (> 16 and < 16), explicit 16 distinction, live updateSettings up/down, and explicit cap <= global', { timeout: limit(180000) }, async (t) => {
  const { cwd } = await repo(t)
  const holds = new Map()
  const started = new Map()
  const stops = []
  let active = 0
  let peak = 0
  const makeCo = (maxWorkers) =>
    new Coordinator({
      maxWorkers,
      autoCleanup: false,
      launch: async (job) => {
        active++
        peak = Math.max(peak, active)
        if (!started.has(job.runId)) started.set(job.runId, [])
        started.get(job.runId).push(job.ticketId)
        job.signal.addEventListener('abort', () => stops.push(job.runId + ':' + job.ticketId), { once: true })
        const h = gate()
        holds.set(job.runId + ':' + job.ticketId, h)
        return {
          dispose: async () => {},
          result: (async () => {
            try {
              if (!(await waitOrAbort(h, job.signal))) return { ok: false, message: 'cancelled' }
              await commit(job)
              return { ok: true }
            } finally {
              active--
            }
          })(),
        }
      },
    })

  // Global 20 (> 16): omitted run dispatches 18 (> 16), while explicit max_workers: 16 stays capped at 16
  const coHigh = makeCo(20)
  try {
    const qOpen = { cwd, parentId: 'captain', runId: 'over-16-open' }
    const sOpen = await coHigh.start({ ...qOpen, manifest: { spec_id: 'over-16-open', tickets: tickets(18, 'A') } })
    assert.equal(sOpen.maxWorkers, 20)
    assert.equal(sOpen.rawMaxWorkers, null)
    await until(() => (started.get('over-16-open')?.length ?? 0) === 18, 'omitted run exceeds 16 under global 20')
    assert.equal(active, 18)
    await coHigh.cancel(qOpen)
    await until(() => active === 0 && coHigh.activeCount === 0, 'over-16-open slots released')

    peak = 0
    const q16 = { cwd, parentId: 'captain', runId: 'explicit-16' }
    const s16 = await coHigh.start({
      ...q16,
      manifest: { spec_id: 'explicit-16', max_workers: 16, tickets: tickets(18, 'B') },
    })
    assert.equal(s16.maxWorkers, 16)
    assert.equal(s16.rawMaxWorkers, 16)
    await until(() => (started.get('explicit-16')?.length ?? 0) === 16, 'explicit 16 caps at 16 under global 20')
    await sleep(150)
    assert.equal(started.get('explicit-16').length, 16)
    assert.equal(peak, 16)
    for (const id of started.get('explicit-16').slice(0, 2)) holds.get('explicit-16:' + id).release()
    await until(() => started.get('explicit-16').length === 18, 'remaining 2 backfill after release')
    assert.equal(peak, 16)
    await coHigh.cancel(q16)
    await until(() => active === 0 && coHigh.activeCount === 0, 'explicit-16 slots released')
  } finally {
    for (const h of holds.values()) h.release()
    await coHigh.close()
  }

  // Global < 16 with live raise/lower: raise backfills, lower does not kill in-flight and only gates new dispatches;
  // explicit per-run cap > global cannot exceed global.
  holds.clear()
  started.clear()
  stops.length = 0
  active = 0
  peak = 0
  const coLow = makeCo(3)
  try {
    const qDyn = { cwd, parentId: 'captain', runId: 'live-resize' }
    const s0 = await coLow.start({ ...qDyn, manifest: { spec_id: 'live-resize', tickets: tickets(6, 'D') } })
    assert.equal(s0.maxWorkers, 3)
    assert.equal(s0.rawMaxWorkers, null)
    await until(() => (started.get('live-resize')?.length ?? 0) === 3, 'starts 3 under global 3')

    // Raise global 3 -> 5: backfills 2 more without stale cache
    coLow.updateSettings({ checks: {}, maxWorkers: 5, checkTimeoutMs: 20000 })
    await until(() => started.get('live-resize').length === 5, 'raising global 3 -> 5 backfills to 5')
    assert.equal((await coLow.status(qDyn)).maxWorkers, 5)
    assert.equal((await coLow.status(qDyn)).rawMaxWorkers, null)

    // Lower global 5 -> 2: keeps all 5 in-flight alive, blocks 6th until active < 2
    coLow.updateSettings({ checks: {}, maxWorkers: 2, checkTimeoutMs: 20000 })
    assert.deepEqual(stops, [])
    assert.equal((await coLow.status(qDyn)).maxWorkers, 2)
    for (const id of started.get('live-resize').slice(0, 3)) holds.get('live-resize:' + id).release()
    await until(() => active === 2, 'active drops to 2')
    await sleep(120)
    assert.equal(started.get('live-resize').length, 5, 'still at lowered cap 2, 6th stays pending')
    holds.get('live-resize:' + started.get('live-resize')[3]).release()
    await until(() => started.get('live-resize').length === 6, 'once active drops below 2, 6th starts')
    assert.deepEqual(stops, [], 'lowering global cap never kills in-flight workers')
    for (const id of started.get('live-resize')) holds.get('live-resize:' + id).release()
    await until(async () => (await coLow.status(qDyn)).complete, 'live-resize completes')

    // Explicit max_workers: 6 under global 2 cannot exceed global 2
    const qExp = { cwd, parentId: 'captain', runId: 'explicit-over-global' }
    const sExp = await coLow.start({
      ...qExp,
      manifest: { spec_id: 'explicit-over-global', max_workers: 6, tickets: tickets(4, 'X') },
    })
    assert.equal(sExp.maxWorkers, 2)
    assert.equal(sExp.rawMaxWorkers, 6)
    await until(() => (started.get('explicit-over-global')?.length ?? 0) === 2, 'explicit 6 capped by global 2')
    await sleep(120)
    assert.equal(started.get('explicit-over-global').length, 2)
    for (const id of started.get('explicit-over-global')) holds.get('explicit-over-global:' + id).release()
    await until(() => started.get('explicit-over-global').length === 4, 'remaining 2 start')
    for (const id of started.get('explicit-over-global')) holds.get('explicit-over-global:' + id).release()
    await until(async () => (await coLow.status(qExp)).complete, 'explicit-over-global completes')
  } finally {
    for (const h of holds.values()) h.release()
    await coLow.close()
  }
})

test('same-session runs share maxWorkers and backfill while different parentId sessions stay independent', { timeout: limit(120000) }, async (t) => {
  const { cwd } = await repo(t)
  const holds = new Map()
  const started = new Map()
  const activeByParent = new Map()
  const peakByParent = new Map()
  const co = new Coordinator({
    maxWorkers: 4,
    autoCleanup: false,
    launch: async (job) => {
      const next = (activeByParent.get(job.parentId) ?? 0) + 1
      activeByParent.set(job.parentId, next)
      peakByParent.set(job.parentId, Math.max(peakByParent.get(job.parentId) ?? 0, next))
      if (!started.has(job.runId)) started.set(job.runId, [])
      started.get(job.runId).push(job.ticketId)
      const h = gate()
      holds.set(job.runId + ':' + job.ticketId, h)
      return {
        dispose: async () => {},
        result: (async () => {
          try {
            await h.wait
            await commit(job)
            return { ok: true }
          } finally {
            activeByParent.set(job.parentId, (activeByParent.get(job.parentId) ?? 1) - 1)
          }
        })(),
      }
    },
  })
  try {
    const q1 = { cwd, parentId: 'captain', runId: 'share-1' }
    const q2 = { cwd, parentId: 'captain', runId: 'share-2' }
    const qOther = { cwd, parentId: 'captain-other', runId: 'isolated-other' }
    await co.start({ ...q1, manifest: { spec_id: 'share-1', tickets: tickets(4, 'R1T') } })
    await until(() => (started.get('share-1')?.length ?? 0) === 4, 'run 1 fills captain session cap 4')

    // Run 2 in the SAME parentId starts while session pool is full -> 0 dispatched and worker-capacity diagnosis
    await co.start({ ...q2, manifest: { spec_id: 'share-2', tickets: tickets(3, 'R2T') } })
    await sleep(120)
    assert.equal(started.get('share-2')?.length ?? 0, 0)
    const s2Blocked = await co.status(q2)
    assert.equal(s2Blocked.runDiagnosis?.kind, 'worker-capacity')
    assert.equal(s2Blocked.runDiagnosis?.scope, 'session')
    assert.deepEqual(s2Blocked.tickets[0].waitReason, { kind: 'session-capacity', active: 4, limit: 4 })

    // Run in a DIFFERENT parentId starts independently and reaches its own full maxWorkers=4
    await co.start({ ...qOther, manifest: { spec_id: 'isolated-other', tickets: tickets(4, 'OT') } })
    await until(() => (started.get('isolated-other')?.length ?? 0) === 4, 'other parentId reaches full cap 4 independently')
    assert.equal(started.get('share-2')?.length ?? 0, 0, 'captain run 2 stays blocked by captain session cap')

    // Releasing 2 slots in captain run 1 backfills 2 tickets in captain run 2, captain peak never exceeds 4
    for (const id of started.get('share-1').slice(0, 2)) holds.get('share-1:' + id).release()
    await until(() => (started.get('share-2')?.length ?? 0) === 2, 'run 2 backfills 2 freed session slots')
    assert.equal(peakByParent.get('captain'), 4, 'combined concurrency in captain never exceeds 4')
    assert.equal(peakByParent.get('captain-other'), 4, 'other parentId independently reached 4')

    for (const h of holds.values()) h.release()
    await until(async () => {
      for (const h of holds.values()) h.release()
      const [s1, s2, s3] = await Promise.all([co.status(q1), co.status(q2), co.status(qOther)])
      return s1.complete && s2.complete && s3.complete
    }, 'all three runs complete')
    assert.equal(peakByParent.get('captain'), 4)
    assert.equal(peakByParent.get('captain-other'), 4)
  } finally {
    for (const h of holds.values()) h.release()
    await co.close()
  }
})

test('approval, append, same-ID replay, restart recovery, and historical ledgers preserve optional vs explicit caps', { timeout: limit(120000) }, async (t) => {
  const { cwd } = await repo(t)
  const holds = new Map()
  const started = new Map()
  const makeCo = (maxWorkers, extra = {}) =>
    new Coordinator({
      maxWorkers,
      autoCleanup: false,
      ...extra,
      launch: async (job) => {
        if (!started.has(job.runId)) started.set(job.runId, [])
        started.get(job.runId).push(job.ticketId)
        const h = gate()
        holds.set(job.runId + ':' + job.ticketId, h)
        return {
          dispose: async () => {},
          result: (async () => {
            await h.wait
            await commit(job)
            return { ok: true }
          })(),
        }
      },
    })

  // 1. Staged run (omitted max_workers) -> add ticket -> approve without maxWorkers -> replay -> raise global
  const co1 = makeCo(2, { requireApproval: true })
  try {
    const q = { cwd, parentId: 'captain', runId: 'staged-omitted' }
    const plan = { spec_id: 'staged-omitted', tickets: tickets(2, 'S') }
    const staged = await co1.start({ ...q, manifest: plan })
    assert.equal(staged.mode, 'staged')
    assert.equal(staged.maxWorkers, 2)
    assert.equal(staged.rawMaxWorkers, null)
    const afterAdd = await co1.add({ ...q, tickets: [{ id: 'S3', title: 'S3' }] })
    assert.equal(afterAdd.rawMaxWorkers, null)
    assert.equal(afterAdd.maxWorkers, 2)
    const [file] = co1.runs.keys()
    const approved = await co1.approve(file, [], { revision: afterAdd.revision })
    assert.equal(approved.rawMaxWorkers, null)
    assert.equal(approved.maxWorkers, 2)
    await until(() => (started.get('staged-omitted')?.length ?? 0) === 2, '2 of 3 start under global 2')
    const replayed = await co1.start({ ...q, manifest: plan })
    assert.equal(replayed.rawMaxWorkers, null)
    assert.equal(replayed.maxWorkers, 2)
    co1.updateSettings({ checks: {}, maxWorkers: 4, checkTimeoutMs: 20000 })
    await until(() => started.get('staged-omitted').length === 3, '3rd starts after global raised to 4')
    for (const id of started.get('staged-omitted')) holds.get('staged-omitted:' + id).release()
    await until(async () => (await co1.status(q)).complete, 'staged-omitted completes')
  } finally {
    for (const h of holds.values()) h.release()
    await co1.close()
  }

  // 2. Approval override survives same-ID replay AND restart; omitted run follows new global after restart;
  //    historical explicit-16 ledger keeps explicit 16 on restart under global 20 and caps at 8 under global 8.
  holds.clear()
  started.clear()
  const co2 = makeCo(6, { requireApproval: true })
  const qOverride = { cwd, parentId: 'captain', runId: 'approval-override' }
  const planOverride = { spec_id: 'approval-override', tickets: tickets(3, 'A') }
  const qRestart = { cwd, parentId: 'captain', runId: 'restart-omitted' }
  const planRestart = { spec_id: 'restart-omitted', tickets: tickets(4, 'R') }
  const qHist = { cwd, parentId: 'captain', runId: 'historical-16' }
  const planHist = { spec_id: 'historical-16', max_workers: 16, tickets: tickets(2, 'H') }
  try {
    const s1 = await co2.start({ ...qOverride, manifest: planOverride })
    const overrideFile = [...co2.runs.keys()].find((f) => f.includes('approval-override'))
    const approved = await co2.approve(overrideFile, [], { maxWorkers: 1, revision: s1.revision })
    assert.equal(approved.rawMaxWorkers, 1)
    assert.equal(approved.maxWorkers, 1)
    await until(() => (started.get('approval-override')?.length ?? 0) === 1, 'approval override caps at 1')
    // Replay same runId must NOT drop the recorded approval override
    const replayed = await co2.start({ ...qOverride, manifest: planOverride })
    assert.equal(replayed.rawMaxWorkers, 1)
    assert.equal(replayed.maxWorkers, 1)
    await sleep(100)
    assert.equal(started.get('approval-override').length, 1)
    await co2.pause(qOverride)

    await co2.start({ ...qRestart, manifest: planRestart })
    await co2.start({ ...qHist, manifest: planHist })
  } finally {
    for (const h of holds.values()) h.release()
    await co2.close()
  }

  // Reopen under global 20
  holds.clear()
  started.clear()
  const coReopen = makeCo(20, { requireApproval: true })
  try {
    await coReopen.attach({ cwd, parentId: 'captain' })
    const reOverride = await coReopen.start({ ...qOverride, manifest: planOverride })
    assert.equal(reOverride.rawMaxWorkers, 1, 'approval override survives restart + replay')
    assert.equal(reOverride.maxWorkers, 1)

    const reRestart = await coReopen.status(qRestart)
    assert.equal(reRestart.rawMaxWorkers, null)
    assert.equal(reRestart.maxWorkers, 20, 'omitted run follows new global cap 20 after restart')

    const reHist = await coReopen.status(qHist)
    assert.equal(reHist.rawMaxWorkers, 16, 'historical explicit 16 stays 16')
    assert.equal(reHist.maxWorkers, 16, 'historical explicit 16 is not relaxed to global 20')

    coReopen.updateSettings({ checks: {}, maxWorkers: 8, checkTimeoutMs: 20000 })
    assert.equal((await coReopen.status(qHist)).maxWorkers, 8, 'historical explicit 16 still capped by lower global 8')
    assert.equal((await coReopen.status(qRestart)).maxWorkers, 8)
  } finally {
    for (const h of holds.values()) h.release()
    await coReopen.close()
  }
})

test('omitted max_workers keeps dependency, preset maxConcurrent, and worker-side verification pool constraints', { timeout: limit(120000) }, async (t) => {
  const { root, cwd } = await repo(t)
  // Part A: dependency + preset maxConcurrent=1 under global 4 with omitted max_workers
  const holds = new Map()
  const started = []
  const coPreset = new Coordinator({
    maxWorkers: 4,
    autoCleanup: false,
    agents: { verifier: { instructions: 'Verify.', maxConcurrent: 1 } },
    launch: async (job) => {
      started.push(job.ticketId)
      const h = gate()
      holds.set(job.ticketId, h)
      return {
        dispose: async () => {},
        result: (async () => {
          await h.wait
          await commit(job)
          return { ok: true }
        })(),
      }
    },
  })
  try {
    const q = { cwd, parentId: 'captain', runId: 'deps-and-presets' }
    await coPreset.start({
      ...q,
      manifest: {
        spec_id: 'deps-and-presets',
        tickets: [
          { id: 'V1', title: 'V1', agent: 'verifier' },
          { id: 'V2', title: 'V2', agent: 'verifier' },
          { id: 'D1', title: 'D1' },
          { id: 'D2', title: 'D2', depends_on: ['D1'] },
        ],
      },
    })
    await until(() => started.length === 2, 'only one verifier and D1 start concurrently')
    await sleep(120)
    assert.deepEqual([...started].sort(), ['D1', 'V1'])
    holds.get('D1').release()
    await until(() => started.includes('D2'), 'D2 starts only after D1 integrates')
    assert.equal(started.includes('V2'), false, 'V2 still waits for V1 preset slot')
    holds.get('V1').release()
    await until(() => started.includes('V2'), 'V2 starts once V1 releases preset slot')
    holds.get('D2').release()
    holds.get('V2').release()
    await until(async () => (await coPreset.status(q)).complete, 'deps-and-presets completes')
  } finally {
    for (const h of holds.values()) h.release()
    await coPreset.close()
  }

  // Part B: worker-side verification with omitted max_workers uses effective limit (never 0/NaN) and respects checkPool
  const gateFile = join(root, 'worker-verify-gate')
  await writeFile(gateFile, '')
  const gatedCheck = [
    [
      process.execPath,
      '-e',
      "const inProbe=process.cwd().includes('probes');if(!inProbe)process.exit(0);" +
        "const fs=require('fs');const t=setInterval(()=>{if(!fs.existsSync(process.argv[1]))clearInterval(t)},20)",
      gateFile,
    ],
  ]
  const coWorker = new Coordinator({
    maxWorkers: 2,
    maxConcurrentChecks: 4,
    checks: { gate: gatedCheck },
    integrationMode: 'worker',
    autoCleanup: false,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        await commit(job)
        return { ok: true }
      })(),
    }),
  })
  try {
    const q = { cwd, parentId: 'captain', runId: 'worker-verify-omitted' }
    await coWorker.start({
      ...q,
      manifest: {
        spec_id: 'worker-verify-omitted',
        tickets: ['W1', 'W2', 'W3'].map((id) => ({ id, title: id, verify: ['gate'] })),
      },
    })
    const checking = async () =>
      (await coWorker.status(q)).tickets.filter((r) => r.livePhase?.stage === 'worker' && r.livePhase.checkId === 'gate')
    await until(async () => (await checking()).length === 2, '2 worker-side checks start under omitted limit + global 2')
    await sleep(150)
    assert.equal((await checking()).length, 2, 'capped by effective limit 2')
    // Raising global 2 -> 3 lets the 3rd worker-side check start
    coWorker.updateSettings({ checks: { gate: gatedCheck }, maxWorkers: 3, checkTimeoutMs: 20000 })
    await until(async () => (await checking()).length === 3, '3rd worker-side check starts after global raised to 3')
    await rm(gateFile)
    await until(async () => (await coWorker.status(q)).complete, 'worker-verify-omitted completes')
  } finally {
    await rm(gateFile, { force: true })
    await coWorker.close()
  }
})
