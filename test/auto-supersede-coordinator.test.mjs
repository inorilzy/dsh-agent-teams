import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import * as gitOps from '../src/git.mjs'
import { RunStore } from '../src/store.mjs'

const exec = promisify(execFile)
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
const pass = [[process.execPath, '-e', 'process.exit(0)']]
const timeScale = process.platform === 'win32' ? 3 : 1
const limit = (ms) => ms * timeScale
const sleep = promisify(setTimeout)

async function until(check, label, ms = 30000) {
  const deadline = Date.now() + limit(ms)
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(30)
  }
  throw new Error('Timeout: ' + label)
}

async function commitWork(job, filename = job.ticketId + '.txt', body = job.ticketId + '\n') {
  await writeFile(join(job.cwd, filename), body)
  await git(job.cwd, 'add', '--', filename)
  const trailers = [
    'DAG-Run: ' + job.runId,
    'DAG-Ticket: ' + job.ticketId,
    'DAG-Attempt: ' + job.attempt,
    'DAG-Complete: yes',
  ].join('\n')
  await git(job.cwd, 'commit', '-qm', 'Deliver ' + job.ticketId, '-m', trailers)
}

function verifierReceipt(job, verdict = 'PASS', evidence = 'Verified integrated candidate') {
  const { results } = JSON.parse(job.prompt.split('\n').at(-1))
  return {
    ok: true,
    detail: JSON.stringify({
      candidateSha: job.baseSha,
      verdict,
      results: results.map(({ criterion }) => ({ criterion, status: verdict, evidence })),
    }),
  }
}

async function createRepo(t, prefix = 'dag-auto-sup-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')
  return cwd
}

function readEvents(file) {
  const db = new RunStore(file)
  try {
    return db.events()
  } finally {
    db.close()
  }
}

test('code replacement with supersedes auto-supersedes two failed leaves, unblocks finalVerifier, and completes', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  let ledgerFile
  const notices = []
  const co = new Coordinator({
    autoCleanup: false,
    checks: { smoke: pass },
    checkMeta: { smoke: { fast: true } },
    integrationMode: 'end',
    rememberRun: (f) => { ledgerFile = f },
    notify: async (n) => {
      notices.push(n)
      return true
    },
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.finalVerifier) return verifierReceipt(job)
        if (job.ticketId === 'old-1') return { ok: true, detail: 'DAG-Outcome: failed' }
        if (job.ticketId === 'old-2') return { ok: true, detail: 'DAG-Outcome: blocked' }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'auto-sup-code' }
  const plan = prepareFinalPlan({
    spec_id: 'auto-sup-code',
    tickets: [
      { id: 'base', title: 'Base work', files: ['base.txt'], verify: ['smoke'] },
      { id: 'old-1', title: 'Failed leaf 1', depends_on: ['base'], files: ['old-1.txt'], verify: ['smoke'] },
      { id: 'old-2', title: 'Blocked leaf 2', depends_on: ['base'], files: ['old-2.txt'], verify: ['smoke'] },
    ],
  })
  await co.start({ ...q, manifest: plan })

  await until(async () => {
    const s = await co.status(q)
    const byId = new Map(s.tickets.map((x) => [x.id, x]))
    return (
      byId.get('base')?.status === 'INTEGRATED' &&
      byId.get('old-1')?.status === 'REJECTED' &&
      byId.get('old-2')?.status === 'BLOCKED'
    )
  }, 'initial leaves settled')

  const added = await co.add({
    ...q,
    tickets: [
      {
        id: 'rep-all',
        title: 'Unified replacement',
        depends_on: ['base'],
        files: ['rep-all.txt'],
        verify: ['smoke'],
        supersedes: ['old-1', 'old-2'],
        supersede_reason: 'Unified implementation covers both old-1 and old-2',
      },
    ],
  })
  assert.equal(Object.hasOwn(added, 'warnings'), false)
  const repRow = added.tickets.find((x) => x.id === 'rep-all')
  assert.deepEqual(repRow.supersedes, ['old-1', 'old-2'])
  assert.equal(repRow.supersedeReason, 'Unified implementation covers both old-1 and old-2')
  const baseRow = added.tickets.find((x) => x.id === 'base')
  assert.equal(Object.hasOwn(baseRow, 'supersedes'), false)
  assert.equal(Object.hasOwn(baseRow, 'supersedeReason'), false)

  const done = await until(async () => {
    const s = await co.status(q)
    if (s.halted) throw new Error(s.diagnostic)
    return s.complete ? s : null
  }, 'run completed after auto-supersede and finalVerifier')

  assert.equal(done.counts.SUPERSEDED, 2)
  assert.equal(done.tickets.find((x) => x.id === 'final-verify')?.status, 'INTEGRATED')
  assert.equal(done.supersessions['old-1'].replacementId, 'rep-all')
  assert.equal(done.supersessions['old-1'].mode, 'auto')
  assert.equal(done.supersessions['old-1'].actor, 'dag_add')
  assert.equal(done.supersessions['old-1'].reason, 'Unified implementation covers both old-1 and old-2')
  assert.equal(done.supersessions['old-2'].replacementId, 'rep-all')
  assert.equal(done.supersessions['old-2'].mode, 'auto')
  assert.equal(done.supersessions['old-2'].actor, 'dag_add')

  const supersededEvents = readEvents(ledgerFile).filter((e) => e.type === 'ticket_superseded')
  assert.equal(supersededEvents.length, 2)
  for (const ev of supersededEvents) {
    assert.equal(ev.details.mode, 'auto')
    assert.equal(ev.details.actor, 'dag_add')
  }
})

test('read-only and non-final verifier (no_changes) replacements auto-supersede mis-typed failed leaves', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  const co = new Coordinator({
    autoCleanup: false,
    integrationMode: 'end',
    agents: {
      reviewer: { instructions: 'Review only' },
      verifier: { instructions: 'Verify commands' },
    },
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.finalVerifier) return verifierReceipt(job)
        if (job.ticketId === 'mistyped-ro' || job.ticketId === 'mistyped-ver') {
          return { ok: true, detail: 'DAG-Outcome: no_changes\nNothing to edit.' }
        }
        if (job.ticketId === 'rep-ro') {
          return { ok: true, detail: 'Read-only inspection complete.\nDAG-Outcome: no_changes' }
        }
        if (job.ticketId === 'rep-ver') {
          return { ok: true, detail: 'Shell diagnostics passed.\nDAG-Outcome: no_changes' }
        }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'auto-sup-nocommit' }
  const plan = prepareFinalPlan(
    {
      spec_id: 'auto-sup-nocommit',
      tickets: [
        { id: 'mistyped-ro', title: 'Code ticket that returned no_changes 1', files: ['a.txt'] },
        { id: 'mistyped-ver', title: 'Code ticket that returned no_changes 2', files: ['b.txt'] },
      ],
    },
    { verifier: { instructions: 'Verify commands' } },
  )
  await co.start({ ...q, manifest: plan })

  await until(async () => {
    const s = await co.status(q)
    const byId = new Map(s.tickets.map((x) => [x.id, x]))
    return (
      byId.get('mistyped-ro')?.status === 'NEEDS_ATTENTION' &&
      byId.get('mistyped-ver')?.status === 'NEEDS_ATTENTION'
    )
  }, 'mistyped tickets entered NEEDS_ATTENTION')

  const addOut = await co.add({
    ...q,
    tickets: [
      {
        id: 'rep-ro',
        title: 'Read-only inspection replacement',
        kind: 'review',
        agent: 'reviewer',
        supersedes: ['mistyped-ro'],
      },
      {
        id: 'rep-ver',
        title: 'Non-final verifier shell diagnostic replacement',
        agent: 'verifier',
        supersedes: ['mistyped-ver'],
        supersedeReason: 'Replaced with non-final verifier supporting no_changes',
      },
    ],
  })
  assert.equal(Object.hasOwn(addOut, 'warnings'), false)

  const done = await until(async () => {
    const s = await co.status(q)
    if (s.halted) throw new Error(s.diagnostic)
    return s.complete ? s : null
  }, 'run completed after read-only and no_changes auto-supersedes')

  assert.equal(done.counts.SUPERSEDED, 2)
  assert.equal(done.supersessions['mistyped-ro'].replacementId, 'rep-ro')
  assert.equal(done.supersessions['mistyped-ro'].mode, 'auto')
  assert.equal(done.supersessions['mistyped-ro'].actor, 'dag_add')
  assert.equal(
    done.supersessions['mistyped-ro'].reason,
    'Automatically superseded by integrated replacement ticket rep-ro',
  )
  assert.equal(done.supersessions['mistyped-ver'].replacementId, 'rep-ver')
  assert.equal(done.supersessions['mistyped-ver'].mode, 'auto')
  assert.equal(done.supersessions['mistyped-ver'].actor, 'dag_add')
  assert.equal(
    done.supersessions['mistyped-ver'].reason,
    'Replaced with non-final verifier supporting no_changes',
  )
})

test('merge-train integration path executes auto-supersedes after publishing', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  const co = new Coordinator({
    autoCleanup: false,
    checks: { smoke: pass },
    integrationMode: 'train',
    trainSize: 4,
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'train-old') return { ok: true, detail: 'DAG-Outcome: failed' }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'auto-sup-train' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'auto-sup-train',
      integration: { mode: 'train' },
      tickets: [{ id: 'train-old', title: 'Old train leaf', files: ['train-old.txt'], verify: ['smoke'] }],
    },
  })

  await until(async () => {
    const s = await co.status(q)
    return s.tickets.find((x) => x.id === 'train-old')?.status === 'REJECTED'
  }, 'train-old rejected')

  await co.add({
    ...q,
    tickets: [
      {
        id: 'train-rep',
        title: 'Train replacement',
        files: ['train-rep.txt'],
        verify: ['smoke'],
        supersedes: ['train-old'],
      },
      {
        id: 'train-peer',
        title: 'Train peer',
        files: ['train-peer.txt'],
        verify: ['smoke'],
      },
    ],
  })

  const done = await until(async () => {
    const s = await co.status(q)
    if (s.halted) throw new Error(s.diagnostic)
    return s.complete ? s : null
  }, 'train run completed with auto-supersede')

  assert.equal(done.counts.SUPERSEDED, 1)
  assert.equal(done.supersessions['train-old'].replacementId, 'train-rep')
  assert.equal(done.supersessions['train-old'].mode, 'auto')
  assert.equal(done.supersessions['train-old'].actor, 'dag_add')
})

test('reconcile recovery path executes auto-supersedes when finishing an open published intent', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  let ledgerFile
  const q = { cwd, parentId: 'captain', runId: 'auto-sup-reconcile' }

  const co1 = new Coordinator({
    autoCleanup: false,
    integrationMode: 'each',
    rememberRun: (f) => { ledgerFile = f },
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'rec-old') return { ok: true, detail: 'DAG-Outcome: failed' }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  try {
    await co1.start({
      ...q,
      manifest: {
        spec_id: 'auto-sup-reconcile',
        integration: { mode: 'each' },
        tickets: [{ id: 'rec-old', title: 'Old ticket', files: ['rec-old.txt'] }],
      },
    })
    await until(async () => {
      const s = await co1.status(q)
      return s.tickets.find((x) => x.id === 'rec-old')?.status === 'REJECTED'
    }, 'rec-old rejected')

    await co1.pause(q)
    await co1.add({
      ...q,
      tickets: [
        {
          id: 'rec-rep',
          title: 'Replacement recovered via reconcile',
          files: ['rec-rep.txt'],
          supersedes: ['rec-old'],
          supersede_reason: 'Recovered intent auto-supersedes rec-old',
        },
      ],
    })
  } finally {
    await co1.close()
  }

  // Simulate a crash right after git ref publication with an open intent in SQLite.
  const db = new RunStore(ledgerFile)
  try {
    const m = db.meta()
    assert.equal(db.setMode('active'), true)
    const claimed = db.claim('rec-rep', {
      baseSha: m.tipSha,
      childId: '11111111-1111-4111-8111-111111111111',
      path: join(cwd, '.fake-wt'),
      branch: 'ticket/auto-sup-reconcile/rec-rep',
    })
    assert.ok(claimed)
    // Create a real commit + merge commit on the integration ref so assertMergeParents passes.
    await git(cwd, 'checkout', '-qb', 'tmp-rec-src', m.tipSha)
    await writeFile(join(cwd, 'rec-rep.txt'), 'recovered\n')
    await git(cwd, 'add', '--', 'rec-rep.txt')
    await git(cwd, 'commit', '-qm', 'rec-rep work')
    const sourceSha = await git(cwd, 'rev-parse', 'HEAD')
    await git(cwd, 'checkout', '-q', 'main')
    const candidatePath = join(cwd, '..', 'rec-cand')
    const candidateSha = await gitOps.buildCandidate(m.repo, candidatePath, m.tipSha, sourceSha)
    await gitOps.publishCandidate(m.repo, m.ref, m.tipSha, candidateSha)
    await gitOps.releaseCandidate(m.repo, candidatePath, candidateSha)
    await git(cwd, 'branch', '-D', 'tmp-rec-src')

    assert.equal(db.move('rec-rep', claimed.lease, 'RUNNING', 'SUBMITTED', { sourceSha }), true)
    assert.equal(
      db.intent('rec-rep', claimed.lease, { oldTip: m.tipSha, sourceSha, candidateSha }),
      true,
    )
  } finally {
    db.close()
  }

  const co2 = new Coordinator({
    autoCleanup: false,
    integrationMode: 'each',
    notify: async () => true,
    launch: async () => assert.fail('no worker should launch during reconcile recovery'),
  })
  t.after(() => co2.close())

  const status = await co2.status(q)
  assert.equal(status.halted, false)
  assert.equal(status.complete, true)
  assert.equal(status.counts.SUPERSEDED, 1)
  assert.equal(status.supersessions['rec-old'].replacementId, 'rec-rep')
  assert.equal(status.supersessions['rec-old'].mode, 'auto')
  assert.equal(status.supersessions['rec-old'].actor, 'dag_add')
  assert.equal(status.supersessions['rec-old'].reason, 'Recovered intent auto-supersedes rec-old')
})

test('runtime guard failures emit ticket_supersede_skipped with notify=true without holding run or failing replacement', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  let ledgerFile
  const notices = []
  const repRunningGate = Promise.withResolvers()
  const oldRunningStarted = Promise.withResolvers()
  const oldRunningRelease = Promise.withResolvers()
  const repDepGate = Promise.withResolvers()

  const co = new Coordinator({
    autoCleanup: false,
    integrationMode: 'each',
    rememberRun: (f) => { ledgerFile = f },
    notify: async (n) => {
      notices.push(n)
      return true
    },
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'old-retry' && job.attempt === 1) {
          return { ok: true, detail: 'DAG-Outcome: failed' }
        }
        if (job.ticketId === 'old-retry' && job.attempt === 2) {
          oldRunningStarted.resolve()
          await oldRunningRelease.promise
          return { ok: true, detail: 'DAG-Outcome: failed' }
        }
        if (job.ticketId === 'rep-while-running') {
          await repRunningGate.promise
          await commitWork(job)
          return { ok: true, detail: 'DAG-Outcome: done' }
        }
        if (job.ticketId === 'old-dep') {
          return { ok: true, detail: 'DAG-Outcome: failed' }
        }
        if (job.ticketId === 'rep-with-late-dep') {
          await repDepGate.promise
          await commitWork(job)
          return { ok: true, detail: 'DAG-Outcome: done' }
        }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'auto-sup-guards' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'auto-sup-guards',
      integration: { mode: 'each' },
      tickets: [
        { id: 'old-retry', title: 'Old ticket that gets retried', files: ['old-retry.txt'] },
        { id: 'old-dep', title: 'Old ticket that gains a late dependent', files: ['old-dep.txt'] },
      ],
    },
  })

  await until(async () => {
    const s = await co.status(q)
    return (
      s.tickets.find((x) => x.id === 'old-retry')?.status === 'REJECTED' &&
      s.tickets.find((x) => x.id === 'old-dep')?.status === 'REJECTED'
    )
  }, 'both initial tickets rejected')

  const repBatch1 = [
    {
      id: 'rep-while-running',
      title: 'Replacement racing a retry',
      files: ['rep-while-running.txt'],
      supersedes: ['old-retry'],
      supersede_reason: 'Replace old-retry',
    },
  ]
  await co.add({ ...q, tickets: repBatch1 })

  const repBatch2 = [
    {
      id: 'rep-with-late-dep',
      title: 'Replacement facing late non-final dependent',
      files: ['rep-with-late-dep.txt'],
      supersedes: ['old-dep'],
    },
  ]
  await co.add({ ...q, tickets: repBatch2 })

  // Guard 1: retry old-retry so it is actively RUNNING.
  await co.retry({ ...q, id: 'old-retry' })
  await oldRunningStarted.promise

  // dag_add rejects a NEW replacement targeting an actively running ticket...
  await assert.rejects(
    () =>
      co.add({
        ...q,
        tickets: [
          {
            id: 'rep-blocked-by-live',
            title: 'Should reject running target',
            files: ['x.txt'],
            supersedes: ['old-retry'],
          },
        ],
      }),
    /currently running/,
  )
  // ...while an idempotent repeat of the already-appended batch succeeds cleanly!
  const repeatSnap = await co.add({ ...q, tickets: repBatch1 })
  assert.equal(Object.hasOwn(repeatSnap, 'warnings'), false)

  // Now let rep-while-running integrate while old-retry is RUNNING.
  repRunningGate.resolve()
  await until(async () => {
    const s = await co.status(q)
    return s.tickets.find((x) => x.id === 'rep-while-running')?.status === 'INTEGRATED'
  }, 'rep-while-running integrated')

  // Guard 2: append a new non-final ticket depending on old-dep before rep-with-late-dep integrates.
  await co.add({
    ...q,
    tickets: [
      {
        id: 'late-child',
        title: 'Late non-final dependent',
        depends_on: ['old-dep'],
        files: ['late-child.txt'],
      },
    ],
  })
  repDepGate.resolve()
  await until(async () => {
    const s = await co.status(q)
    return s.tickets.find((x) => x.id === 'rep-with-late-dep')?.status === 'INTEGRATED'
  }, 'rep-with-late-dep integrated')

  oldRunningRelease.resolve()
  await until(async () => {
    const events = readEvents(ledgerFile).filter((e) => e.type === 'ticket_supersede_skipped')
    return events.length === 2 && notices.filter((n) => /\[自动替代已跳过\]/.test(n.text)).length >= 2
  }, 'both ticket_supersede_skipped events persisted and notified')

  const snap = await co.status(q)
  assert.equal(snap.halted, false)
  assert.equal(snap.mode, 'active')
  assert.equal(snap.tickets.find((x) => x.id === 'rep-while-running')?.status, 'INTEGRATED')
  assert.equal(snap.tickets.find((x) => x.id === 'rep-with-late-dep')?.status, 'INTEGRATED')
  assert.equal(snap.supersessions, undefined)

  const skipped = readEvents(ledgerFile).filter((e) => e.type === 'ticket_supersede_skipped')
  assert.equal(skipped.length, 2)
  const skipRunning = skipped.find((e) => e.ticketId === 'old-retry')
  assert.ok(skipRunning)
  assert.equal(skipRunning.details.replacementId, 'rep-while-running')
  assert.equal(skipRunning.details.declaredReason, 'Replace old-retry')
  assert.equal(skipRunning.details.mode, 'auto')
  assert.equal(skipRunning.details.actor, 'dag_add')
  assert.match(skipRunning.details.reason, /currently running/i)

  const skipDep = skipped.find((e) => e.ticketId === 'old-dep')
  assert.ok(skipDep)
  assert.equal(skipDep.details.replacementId, 'rep-with-late-dep')
  assert.equal(skipDep.details.mode, 'auto')
  assert.equal(skipDep.details.actor, 'dag_add')
  assert.match(skipDep.details.reason, /late-child/)

  const skipNotices = notices.filter((n) => /\[自动替代已跳过\]/.test(n.text))
  const noticeRunning = skipNotices.find((n) => n.eventId === skipRunning.id)
  const noticeDep = skipNotices.find((n) => n.eventId === skipDep.id)
  assert.ok(noticeRunning, 'expected outbox notification for skipRunning')
  assert.ok(noticeDep, 'expected outbox notification for skipDep')
  assert.ok(noticeRunning.text.includes('old-retry') && noticeRunning.text.includes('rep-while-running'))
  assert.ok(noticeDep.text.includes('old-dep') && noticeDep.text.includes('rep-with-late-dep'))
})

test('snapshot waitReason on PENDING finalVerifier counts superseded dependencies as satisfied', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  const slowGate = Promise.withResolvers()
  const slowStarted = Promise.withResolvers()

  const co = new Coordinator({
    autoCleanup: false,
    integrationMode: 'end',
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.finalVerifier) return verifierReceipt(job)
        if (job.ticketId === 'old-leaf') return { ok: true, detail: 'DAG-Outcome: failed' }
        if (job.ticketId === 'slow-leaf') {
          slowStarted.resolve()
          await slowGate.promise
        }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'wait-superseded' }
  const plan = prepareFinalPlan({
    spec_id: 'wait-superseded',
    tickets: [
      { id: 'old-leaf', title: 'Old leaf', files: ['old-leaf.txt'] },
      { id: 'slow-leaf', title: 'Slow leaf', files: ['slow-leaf.txt'] },
    ],
  })
  await co.start({ ...q, manifest: plan })
  await slowStarted.promise
  await until(async () => {
    const s = await co.status(q)
    return s.tickets.find((x) => x.id === 'old-leaf')?.status === 'REJECTED'
  }, 'old-leaf rejected')

  await co.add({
    ...q,
    tickets: [
      {
        id: 'rep-leaf',
        title: 'Replacement leaf',
        files: ['rep-leaf.txt'],
        supersedes: ['old-leaf'],
      },
    ],
  })

  const mid = await until(async () => {
    const s = await co.status(q)
    return s.supersessions?.['old-leaf'] ? s : null
  }, 'old-leaf auto-superseded while slow-leaf still running')

  const fv = mid.tickets.find((x) => x.id === 'final-verify')
  assert.equal(fv.status, 'PENDING')
  // final-verify depends on ['old-leaf', 'slow-leaf', 'rep-leaf']:
  // old-leaf (SUPERSEDED) + rep-leaf (INTEGRATED) = 2 of 3 satisfied!
  assert.deepEqual(fv.waitReason, { kind: 'dependencies', done: 2, total: 3 })
  assert.notEqual(mid.runDiagnosis?.kind, 'blocked')

  slowGate.resolve()
  const done = await until(async () => {
    const s = await co.status(q)
    if (s.halted) throw new Error(s.diagnostic)
    return s.complete ? s : null
  }, 'run completed after slow-leaf finished')
  assert.equal(done.tickets.find((x) => x.id === 'final-verify')?.status, 'INTEGRATED')
})

test('dag_run and dag_add return non-blocking warnings for misconfigured code tickets and omit warnings for clean tickets', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  const co = new Coordinator({
    autoCleanup: false,
    requireApproval: true,
    agents: {
      reviewer: { instructions: 'Review only' },
      verifier: { instructions: 'Verify commands' },
    },
    notify: async () => true,
    launch: async () => assert.fail('staged runs do not dispatch'),
  })
  t.after(() => co.close())

  // 1. Misconfigured manifest in dag_run -> returns warnings without blocking
  const qWarn = { cwd, parentId: 'captain', runId: 'warn-start' }
  const warnedStart = await co.start({
    ...qWarn,
    manifest: prepareFinalPlan(
      {
        spec_id: 'warn-start',
        tickets: [
          {
            id: 'diag-code',
            title: 'Diagnostic only check',
            prompt: 'Inspect the config without making any repo changes.',
            files: ['src/app.js'],
          },
          {
            id: 'missing-fields',
            title: 'Implement feature',
            prompt: 'Add the new helper.',
          },
          {
            id: 'clean-code',
            title: 'Clean code ticket',
            prompt: 'Update src/clean.js.',
            files: ['src/clean.js'],
          },
        ],
      },
      { verifier: { instructions: 'Verify commands' } },
    ),
  })
  assert.equal(warnedStart.mode, 'staged')
  assert.ok(Array.isArray(warnedStart.warnings))
  assert.equal(warnedStart.warnings.length, 2)
  assert.match(warnedStart.warnings[0], /^diag-code: .*NEEDS_ATTENTION/)
  assert.match(warnedStart.warnings[1], /^missing-fields: .*no files, produces, or verify/)

  // 2. Clean manifest in dag_run -> omits warnings key entirely
  const qClean = { cwd, parentId: 'captain', runId: 'clean-start' }
  const cleanStart = await co.start({
    ...qClean,
    manifest: prepareFinalPlan(
      {
        spec_id: 'clean-start',
        tickets: [
          { id: 'impl-a', title: 'Implement A', files: ['src/a.js'] },
          { id: 'rev-a', title: 'Read-only review', kind: 'review', agent: 'reviewer' },
          { id: 'ver-mid', title: 'Non-final verifier', agent: 'verifier', final_verifier: false },
        ],
      },
      { verifier: { instructions: 'Verify commands' } },
    ),
  })
  assert.equal(cleanStart.mode, 'staged')
  assert.equal(Object.hasOwn(cleanStart, 'warnings'), false)

  // 3. dag_add with misconfigured code tickets -> returns warnings; repeat omits warnings
  const badBatch = [
    { id: 'add-diag', title: '仅做诊断检查', prompt: '不要修改仓库文件，只输出诊断报告。', files: ['a.js'] },
    { id: 'add-bare', title: 'Bare code ticket', prompt: 'Fix a bug.' },
  ]
  const warnedAdd = await co.add({ ...qClean, tickets: badBatch })
  assert.ok(Array.isArray(warnedAdd.warnings))
  assert.equal(warnedAdd.warnings.length, 2)
  assert.match(warnedAdd.warnings[0], /^add-diag: .*NEEDS_ATTENTION/)
  assert.match(warnedAdd.warnings[1], /^add-bare: .*no files, produces, or verify/)

  const repeatAdd = await co.add({ ...qClean, tickets: badBatch })
  assert.equal(Object.hasOwn(repeatAdd, 'warnings'), false)

  // 4. dag_add with clean tickets -> omits warnings key
  const cleanAdd = await co.add({
    ...qClean,
    tickets: [
      { id: 'add-good', title: 'Good code ticket', files: ['src/good.js'] },
      { id: 'add-ro', title: 'Read-only audit', kind: 'audit', agent: 'reviewer' },
      { id: 'add-ver', title: 'Non-final verifier', agent: 'verifier' },
    ],
  })
  assert.equal(Object.hasOwn(cleanAdd, 'warnings'), false)
})

test('manual Coordinator.supersede enforces mode=manual and actor=authenticated-owner', { timeout: limit(30000) }, async (t) => {
  const cwd = await createRepo(t)
  let ledgerFile
  const co = new Coordinator({
    autoCleanup: false,
    integrationMode: 'each',
    rememberRun: (f) => { ledgerFile = f },
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'old-manual') return { ok: true, detail: 'DAG-Outcome: failed' }
        await commitWork(job)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'captain', runId: 'manual-sup-audit' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'manual-sup-audit',
      integration: { mode: 'each' },
      tickets: [
        { id: 'old-manual', title: 'Old manual leaf', files: ['old-manual.txt'] },
        { id: 'rep-manual', title: 'Manual replacement', files: ['rep-manual.txt'] },
      ],
    },
  })

  const settled = await until(async () => {
    const s = await co.status(q)
    const liveRun = co.runs.get(ledgerFile)
    return (
      s.tickets.find((x) => x.id === 'old-manual')?.status === 'REJECTED' &&
      s.tickets.find((x) => x.id === 'rep-manual')?.status === 'INTEGRATED' &&
      liveRun &&
      !liveRun.integration &&
      liveRun.work.size === 0
        ? s
        : null
    )
  }, 'old-manual rejected and rep-manual integrated')

  const rep = settled.tickets.find((x) => x.id === 'rep-manual')
  const after = await co.supersede(ledgerFile, {
    id: 'old-manual',
    attempt: 1,
    replacementId: 'rep-manual',
    replacementSha: rep.landedSha,
    tipSha: settled.verifiedSha,
    reason: 'Manual owner supersede',
    mode: 'auto',
    actor: 'spoofed',
  })

  assert.equal(after.complete, true)
  assert.equal(after.counts.SUPERSEDED, 1)
  assert.equal(after.supersessions['old-manual'].mode, 'manual')
  assert.equal(after.supersessions['old-manual'].actor, 'authenticated-owner')
  assert.equal(after.supersessions['old-manual'].reason, 'Manual owner supersede')

  const ev = readEvents(ledgerFile).find((e) => e.type === 'ticket_superseded')
  assert.ok(ev)
  assert.equal(ev.details.mode, 'manual')
  assert.equal(ev.details.actor, 'authenticated-owner')
})
