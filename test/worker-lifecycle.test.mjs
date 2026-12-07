import test from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Coordinator } from '../src/coordinator.mjs'
import { readLedger } from '../src/dashboard.mjs'

const exec = promisify(execFile)
async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
}
function gate() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-lifecycle-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { cwd, parentId: 'captain', runId: 'lifecycle' }
}
async function commit(job) {
  await writeFile(join(job.cwd, job.ticketId + '.txt'), String(job.attempt))
  await git(job.cwd, 'add', '--', job.ticketId + '.txt')
  await git(job.cwd, 'commit', '-qm', job.ticketId, '-m',
    `DAG-Run: ${job.runId}\nDAG-Ticket: ${job.ticketId}\nDAG-Attempt: ${job.attempt}\nDAG-Complete: yes`)
}
async function until(read, label) {
  const deadline = Date.now() + (process.platform === 'win32' ? 60000 : 20000)
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await sleep(10)
  }
  throw new Error('Timed out: ' + label)
}
const plan = (ids) => ({ spec_id: 'lifecycle', max_workers: 1, tickets: ids.map((id) => ({ id, title: id })) })

test('stop returns while a real checkout hook is blocked, retaining its job and forbidding every retry until Git exits', async (t) => {
  const q = await fixture(t), root = dirname(q.cwd)
  const started = join(root, 'checkout-started'), release = join(root, 'checkout-release'), driver = join(root, 'checkout-hook.mjs')
  await writeFile(driver, [
    "import { access, writeFile } from 'node:fs/promises'",
    "import { setTimeout as sleep } from 'node:timers/promises'",
    'await writeFile(' + JSON.stringify(started) + ', "started")',
    'while (true) {',
    '  try { await access(' + JSON.stringify(release) + '); break } catch {}',
    '  await sleep(10)',
    '}',
  ].join('\n'))
  // Git for Windows runs hooks through its shell too. Quote both absolute paths
  // and use forward slashes so spaces in the Node installation remain safe.
  const shellQuote = (path) => "'" + path.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'"
  await writeFile(join(q.cwd, '.git', 'hooks', 'post-checkout'),
    '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(driver) + '\n', { mode: 0o755 })
  let launches = 0, timer
  const co = new Coordinator({ autoCleanup: false, workerStopTimeoutMs: 40, notify: async () => true,
    launch: async () => { launches++; return { result: Promise.resolve({ ok: false }), dispose: async () => {} } },
  })
  try {
    await co.start({ ...q, manifest: plan(['A']) })
    await until(async () => { try { return await readFile(started, 'utf8') } catch { return false } }, 'checkout hook entered')
    const run = [...co.runs.values()][0], job = run.work.get('A'), original = run.db.get('A')
    const stopped = await Promise.race([
      co.stop({ ...q, id: 'A' }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('stop waited for the blocked Git hook')), process.platform === 'win32' ? 6000 : 2000) }),
    ])
    clearTimeout(timer)
    assert.equal(stopped.tickets[0].status, 'NEEDS_ATTENTION')
    assert.equal(stopped.tickets[0].workerLifecycle.stoppedAt, null)
    assert.match(stopped.tickets[0].workerLifecycle.stopError, /Git preparation.*cleanup.*retains its worker slot/)
    assert.equal(run.db.get('A').lease, null, 'the lease was revoked before returning')
    assert.equal(run.work.get('A'), job, 'the pending Git operation still owns its exact job')
    assert.equal(co.activeCount, 1)
    assert.equal(job.quiet, false)
    assert.equal(run.safeChildren.has(original.childId), false)
    await assert.rejects(co.retry({ ...q, id: 'A' }), /Prior runner has not released/)
    await assert.rejects(co.retry({ ...q, id: 'A', isolated: true }), /Prior runner has not released/)
    assert.equal(run.db.get('A').path, original.path)
    assert.equal(launches, 0)
    await writeFile(release, 'release')
    await until(() => !run.work.has('A'), 'original Git job finished')
    const settled = (await co.status(q)).tickets[0]
    assert.equal(settled.status, 'NEEDS_ATTENTION')
    assert.ok(settled.workerLifecycle.stoppedAt)
    assert.equal(settled.workerLifecycle.stopError, null)
    assert.equal(job.quiet, true)
    assert.equal(co.activeCount, 0)
    assert.equal(run.safeChildren.has(original.childId), true)
    assert.equal(launches, 0, 'a checkout that finishes after revocation must never launch a worker')
  } finally {
    clearTimeout(timer)
    await writeFile(release, 'release')
    await co.close()
  }
})

test('single-ticket stop revokes before dispose, settles a never-ending result, and lets other tickets run', async (t) => {
  const q = await fixture(t)
  const late = gate(), jobs = []
  let co
  // This is the confirmed-stop case: the disposal checks authorization through
  // real Git processes. Use the production stop budget, not a 100 ms race.
  co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => {
      jobs.push(job)
      if (job.ticketId === 'A' && job.attempt === 1) return {
        result: late.promise,
        dispose: async () => assert.equal(await co.childAuthorization(job), 'retired'),
      }
      return { result: commit(job).then(() => ({ ok: true })), dispose: async () => {} }
    },
  })
  try {
    await co.start({ ...q, manifest: plan(['A', 'B']) })
    const run = [...co.runs.values()][0]
    await until(() => run.work.get('A')?.handle, 'first worker attached')
    assert.equal(jobs.length, 1)
    const stopped = await co.stop({ ...q, id: 'A' })
    assert.equal(stopped.mode, 'active')
    assert.equal(stopped.tickets[0].status, 'NEEDS_ATTENTION')
    assert.ok(stopped.tickets[0].workerLifecycle.stoppedAt, stopped.tickets[0].workerLifecycle.stopError ?? 'stop was not confirmed')
    await until(async () => (await co.status(q)).tickets[1].status === 'INTEGRATED', 'other ticket integrates')
    const old = jobs[0]
    await co.retry({ ...q, id: 'A' })
    late.resolve({ ok: true, detail: 'late completion' })
    const done = await until(async () => { const s = await co.status(q); return s.complete && s }, 'retry completes')
    assert.equal(done.tickets[0].attempt, 2)
    assert.equal(jobs.find((j) => j.ticketId === 'A' && j.attempt === 2).cwd, old.cwd)
    assert.equal(run.db.events().filter((e) => e.type === 'submitted' && e.ticketId === 'A' && e.attempt === 1).length, 0)
  } finally { late.resolve({ ok: false }); await co.close() }
})

for (const failure of ['reject', 'hang']) {
  test('unconfirmed ' + failure + ' stop blocks worktree reuse, permits isolation, and fences old activity', async (t) => {
    const q = await fixture(t)
    const oldResult = gate(), oldDispose = gate(), newResult = gate(), jobs = []
    const co = new Coordinator({ autoCleanup: false, workerStopTimeoutMs: 30, notify: async () => true,
      launch: async (job) => {
        jobs.push(job)
        if (job.attempt === 1) {
          await writeFile(join(job.cwd, 'old.txt'), 'preserved')
          return { result: oldResult.promise,
            dispose: () => failure === 'hang' ? oldDispose.promise : Promise.reject(new Error('termination failed')) }
        }
        return { result: newResult.promise.then(async () => { await commit(job); return { ok: true } }), dispose: async () => {} }
      },
    })
    try {
      await co.start({ ...q, manifest: plan(['A']) })
      await until(() => jobs.length, 'old worker')
      const stopped = await co.stop({ ...q, id: 'A' })
      assert.ok(stopped.tickets[0].workerLifecycle.stopError)
      assert.equal(stopped.tickets[0].workerLifecycle.stoppedAt, null)
      await assert.rejects(co.retry({ ...q, id: 'A' }), /Cannot prove/)
      await co.retry({ ...q, id: 'A', isolated: true })
      await until(() => jobs.length === 2, 'isolated worker')
      assert.notEqual(jobs[0].cwd, jobs[1].cwd)
      assert.equal(await readFile(join(jobs[0].cwd, 'old.txt'), 'utf8'), 'preserved')
      const before = (await co.status(q)).tickets[0].workerLifecycle
      assert.equal(await co.workerActivity(jobs[0], 'tool'), false)
      oldResult.resolve({ ok: true })
      oldDispose.resolve()
      await sleep(10)
      assert.deepEqual((await co.status(q)).tickets[0].workerLifecycle, before, 'old callbacks cannot edit the new attempt')
      assert.equal(await co.workerActivity(jobs[1], 'model-step'), true)
      newResult.resolve()
      await until(async () => (await co.status(q)).complete, 'isolated completion')
    } finally { oldResult.resolve({ ok: false }); oldDispose.resolve(); newResult.resolve(); await co.close() }
  })
}

test('soft thresholds warn once durably, polls are not activity, and cold dashboard is read-only', async (t) => {
  const q = await fixture(t)
  const jobs = [], notices = []
  const co = new Coordinator({ autoCleanup: false, workerTimeoutMs: 80, workerIdleTimeoutMs: 0,
    notify: async (e) => { notices.push(e); return true },
    launch: async (job) => { jobs.push(job); return { result: new Promise(() => {}), dispose: async () => {} } },
  })
  try {
    await co.start({ ...q, manifest: plan(['A']) })
    await until(() => jobs.length, 'worker')
    assert.equal(await co.workerActivity(jobs[0], 'tool'), true)
    const at = (await co.status(q)).tickets[0].workerLifecycle.lastActivityAt
    const warning = await until(async () => {
      const s = await co.status(q)
      return s.tickets[0].workerLifecycle.softTimeoutAt && s
    }, 'soft warning')
    assert.equal(warning.tickets[0].status, 'RUNNING')
    assert.equal(warning.tickets[0].workerLifecycle.lastActivityAt, at)
    for (let i = 0; i < 4; i++) await co.status(q)
    const run = [...co.runs.values()][0]
    await until(() => notices.length === 1, 'warning delivered')
    assert.equal(run.db.events().filter((e) => e.type === 'worker_soft_timeout').length, 1)
    const before = run.db.events().length
    const cold = readLedger(run.file, q, true, 16)
    assert.deepEqual(cold.tickets[0].workerLifecycle, warning.tickets[0].workerLifecycle)
    assert.equal(run.db.events().length, before)
    await co.stop({ ...q, id: 'A' })
    const stopped = readLedger(run.file, q, true, 16).tickets[0]
    assert.ok(stopped.workerLifecycle.stoppedAt)
    assert.equal(stopped.status, 'NEEDS_ATTENTION')
  } finally { await co.close() }
})

test('a late launch after stop is disposed by its original handle and cannot revive its lease', async (t) => {
  const q = await fixture(t), launch = gate(), jobs = []
  let disposals = 0
  const co = new Coordinator({ workerStopTimeoutMs: 30, autoCleanup: false, notify: async () => true,
    launch: async (job) => { jobs.push(job); return launch.promise },
  })
  try {
    await co.start({ ...q, manifest: plan(['A']) })
    await until(() => jobs.length, 'launch issued')
    const stopped = await co.stop({ ...q, id: 'A' })
    assert.ok(stopped.tickets[0].workerLifecycle.stopError)
    launch.resolve({ result: Promise.resolve({ ok: true }), dispose: async () => { disposals++ } })
    await until(() => disposals === 1, 'late activation disposed')
    await until(async () => (await co.status(q)).tickets[0].workerLifecycle.stoppedAt, 'late stop proof')
    assert.equal(await co.childAuthorization(jobs[0]), 'retired')
    assert.equal((await co.status(q)).tickets[0].status, 'NEEDS_ATTENTION')
  } finally { launch.resolve({ result: Promise.resolve({ ok: false }), dispose: async () => {} }); await co.close() }
})

for (const action of ['stop', 'close']) {
  test('a rejected late completion is observed after ' + action + ' wins the launch race', async (t) => {
    const q = await fixture(t), launch = gate(), completion = gate(), jobs = []
    let disposals = 0
    const co = new Coordinator({ workerStopTimeoutMs: 30, autoCleanup: false, notify: async () => true,
      launch: async (job) => { jobs.push(job); return launch.promise },
    })
    try {
      await co.start({ ...q, manifest: plan(['A']) })
      await until(() => jobs.length, 'launch issued')
      if (action === 'stop') await co.stop({ ...q, id: 'A' })
      else await co.close()
      launch.resolve({ result: completion.promise, dispose: async () => { disposals++ } })
      completion.reject(new Error('late completion capture failed'))
      await until(() => disposals === 1, 'late activation disposed')
      // node:test treats an unhandled rejection as a failure. Leave a turn for
      // it to surface even though no caller is awaiting the detached result.
      await sleep(10)
      assert.equal(await co.childAuthorization(jobs[0]), 'retired')
    } finally {
      launch.resolve({ result: completion.promise, dispose: async () => {} })
      completion.resolve({ ok: false })
      await co.close()
    }
  })
}

test('observing a completion rejection does not turn a normal worker failure into success', async (t) => {
  const q = await fixture(t)
  let disposals = 0
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async () => ({ result: Promise.reject(new Error('completion capture failed')), dispose: async () => { disposals++ } }),
  })
  try {
    await co.start({ ...q, manifest: plan(['A']) })
    const failed = await until(async () => {
      const snapshot = await co.status(q)
      return snapshot.tickets[0].status === 'NEEDS_ATTENTION' && snapshot
    }, 'normal completion failure')
    assert.match(failed.tickets[0].message, /completion capture failed/)
    assert.equal(failed.complete, false)
    assert.equal(disposals, 1)
  } finally { await co.close() }
})

test('real activity postpones inactivity diagnostics; repeated reads do not', async (t) => {
  const q = await fixture(t), jobs = []
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => { jobs.push(job); return { result: new Promise(() => {}), dispose: async () => {} } },
  })
  try {
    await co.start({ ...q, manifest: plan(['A']) })
    await until(() => jobs.length, 'worker')
    await co.workerActivity(jobs[0], 'model-step')
    co.updateSettings({ checks: {}, maxWorkers: 16, checkTimeoutMs: 120000, workerIdleTimeoutMs: 200 })
    for (let i = 0; i < 5; i++) {
      await sleep(60)
      assert.equal(await co.workerActivity(jobs[0], 'tool'), true)
      assert.equal((await co.status(q)).tickets[0].workerLifecycle.softTimeoutAt, null)
    }
    const at = (await co.status(q)).tickets[0].workerLifecycle.lastActivityAt
    const warned = await until(async () => {
      const life = (await co.status(q)).tickets[0].workerLifecycle
      return life.softTimeoutAt && life
    }, 'inactivity warning')
    assert.equal(warned.lastActivityAt, at)
    assert.equal(warned.softTimeoutReason, 'inactivity')
    await co.stop({ ...q, id: 'A' })
  } finally { await co.close() }
})
