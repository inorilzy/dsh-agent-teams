import test from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Coordinator } from '../src/coordinator.mjs'

const exec = promisify(execFile)
async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
}
function gate() {
  let resolve
  const promise = new Promise((yes) => { resolve = yes })
  return { promise, resolve }
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-pump-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, cwd, parentId: 'captain', runId: 'pump' }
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
// Every git process the coordinator starts writes one "start" event here, so
// the count is of real spawns, not of calls into our own wrapper.
async function spawnLog(t, root) {
  const file = join(root, 'trace2.jsonl')
  await writeFile(file, '')
  const previous = process.env.GIT_TRACE2_EVENT
  process.env.GIT_TRACE2_EVENT = file
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT
    else process.env.GIT_TRACE2_EVENT = previous
  })
  return async () => (await readFile(file, 'utf8')).split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((e) => e.event === 'start').map((e) => e.argv.slice(1).join(' '))
}

test('chatty workers on a run whose ready tickets are waiting for capacity cause no git reads', async (t) => {
  const q = await fixture(t), release = gate(), jobs = []
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => {
      jobs.push(job)
      return { result: release.promise.then(async () => { await commit(job); return { ok: true } }), dispose: async () => {} }
    },
  })
  try {
    await co.start({ ...q, manifest: { spec_id: 'pump', max_workers: 1,
      tickets: ['A', 'B', 'C'].map((id) => ({ id, title: id })) } })
    await until(() => jobs.length, 'first worker')
    const run = [...co.runs.values()][0]
    await until(() => run.pump === null, 'start-up pump settled')
    const pumped = []
    const original = co._pump.bind(co)
    co._pump = (r) => { pumped.push(r); return original(r) }
    const spawned = await spawnLog(t, q.root)
    const events = 50
    for (let i = 0; i < events; i++) {
      assert.equal(await co.workerActivity(jobs[0], i % 2 ? 'tool' : 'model-step'), true)
      await until(() => run.pump === null, 'pump idle')
    }
    const calls = await spawned()
    const tipReads = calls.filter((c) => c.startsWith('rev-parse') && c.includes('^{commit}')).length
    t.diagnostic(`${events} worker events: ${pumped.length} pumps, ${calls.length} git spawns, ${tipReads} tip reads`)
    assert.ok(pumped.length >= 1, 'activity still wakes the run')
    assert.ok(tipReads <= 1, `${tipReads} tip reads for ${events} events`)
    assert.ok(calls.length <= 2, `${calls.length} git spawns for ${events} events: ${[...new Set(calls)].join(' | ')}`)
    assert.equal(jobs.length, 1, 'the full lane started nothing else')
  } finally { release.resolve(); await co.close() }
})

test('a ticket held back by capacity is dispatched when the lane frees, with the tip checked then', async (t) => {
  const q = await fixture(t), release = gate(), jobs = []
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => {
      jobs.push(job)
      return { result: (job.ticketId === 'A' ? release.promise : Promise.resolve()).then(async () => { await commit(job); return { ok: true } }),
        dispose: async () => {} }
    },
  })
  try {
    await co.start({ ...q, manifest: { spec_id: 'pump', max_workers: 1,
      tickets: ['A', 'B'].map((id) => ({ id, title: id })) } })
    await until(() => jobs.length, 'first worker')
    for (let i = 0; i < 5; i++) await co.workerActivity(jobs[0], 'tool')
    assert.equal(jobs.length, 1)
    release.resolve()
    await until(async () => (await co.status(q)).complete, 'both tickets integrated')
    assert.deepEqual(jobs.map((j) => j.ticketId).sort(), ['A', 'B'])
  } finally { release.resolve(); await co.close() }
})

test('an event that lands while a pump is running still gets its own pump', async (t) => {
  const q = await fixture(t), release = gate(), jobs = []
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => {
      jobs.push(job)
      return { result: release.promise.then(async () => { await commit(job); return { ok: true } }), dispose: async () => {} }
    },
  })
  try {
    await co.start({ ...q, manifest: { spec_id: 'pump', max_workers: 1, tickets: [{ id: 'A', title: 'A' }] } })
    await until(() => jobs.length, 'worker')
    const run = [...co.runs.values()][0]
    await until(() => run.pump === null, 'start-up pump settled')
    const inside = gate(), proceed = gate()
    let pumps = 0
    const original = co._pump.bind(co)
    co._pump = async (r) => {
      pumps++
      if (pumps === 1) { inside.resolve(); await proceed.promise }
      return original(r)
    }
    co._wake(run)
    await inside.promise
    co._wake(run)
    co._wake(run)
    co._wake(run)
    proceed.resolve()
    await until(() => run.pump === null && pumps >= 2, 'second pump')
    assert.equal(pumps, 2, 'wakes that arrived mid-pump collapse into exactly one more pump')
    await sleep(30)
    assert.equal(pumps, 2)
  } finally { release.resolve(); await co.close() }
})

test('a ref moved outside the ledger while the lane was full still holds the run before the next dispatch', async (t) => {
  const q = await fixture(t), finish = gate(), jobs = []
  const co = new Coordinator({ autoCleanup: false, notify: async () => true,
    launch: async (job) => {
      jobs.push(job)
      return { result: finish.promise.then(() => ({ ok: false, detail: 'gave up' })), dispose: async () => {} }
    },
  })
  try {
    await co.start({ ...q, manifest: { spec_id: 'pump', max_workers: 1,
      tickets: ['A', 'B'].map((id) => ({ id, title: id })) } })
    await until(() => jobs.length, 'first worker')
    const foreign = await git(q.cwd, 'commit-tree', '-m', 'x', 'HEAD^{tree}')
    await git(q.cwd, 'update-ref', 'refs/heads/integration/pump', foreign)
    finish.resolve()
    const held = await until(async () => {
      const s = await co.status(q)
      return s.mode === 'paused' && s
    }, 'run held')
    assert.match(held.diagnostic, /Integration ref changed outside the verified ledger/)
    assert.equal(jobs.length, 1, 'B was never dispatched on the moved ref')
  } finally { finish.resolve(); await co.close() }
})
