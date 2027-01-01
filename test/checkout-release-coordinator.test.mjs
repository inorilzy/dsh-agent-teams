import test from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Coordinator } from '../src/coordinator.mjs'

const exec = promisify(execFile)
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env })).stdout.trim()
const limit = (ms) => ms * (process.platform === 'win32' ? 3 : 1)
async function until(check, label, ms = 90000) {
  const deadline = Date.now() + limit(ms)
  while (Date.now() < deadline) {
    const v = await check()
    if (v) return v
    await sleep(40)
  }
  throw Error('Timeout: ' + label)
}
async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-release-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  await writeFile(join(cwd, '.git', 'info', 'exclude'), 'node_modules/\n*.env\n')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return cwd
}
async function commit(job) {
  await writeFile(join(job.cwd, job.ticketId + '.txt'), job.ticketId)
  await git(job.cwd, 'add', '--', job.ticketId + '.txt')
  const trailers = ['DAG-Run: ' + job.runId, 'DAG-Ticket: ' + job.ticketId, 'DAG-Attempt: ' + job.attempt, 'DAG-Complete: yes'].join('\n')
  await git(job.cwd, 'commit', '-qm', 'Deliver ' + job.ticketId, '-m', trailers)
}
// The check runs in the candidate checkout; what it leaves there decides whether release keeps it.
const script = (body) => [process.execPath, '-e', "const fs=require('fs');" + body]
const checks = {
  built: [script("fs.mkdirSync('node_modules/pkg',{recursive:true});fs.writeFileSync('node_modules/pkg/index.js','x')")],
  leaky: [script("fs.mkdirSync('node_modules/pkg',{recursive:true});fs.writeFileSync('node_modules/pkg/index.js','x');fs.writeFileSync('local.env','x')")],
}

test(
  'a candidate that cannot be released is surfaced in the ledger, not swallowed; dag_cleanup sweeps it once tidy',
  { timeout: limit(90000) },
  async (t) => {
    const cwd = await repo(t)
    const co = new Coordinator({
      checks,
      autoCleanup: false,
      notify: async () => true,
      launch: async (job) => ({
        dispose: async () => {},
        result: (async () => {
          await commit(job)
          return { ok: true }
        })(),
      }),
    })
    const q = { cwd, parentId: 'captain', runId: 'release-kept' }
    try {
      await co.start({
        ...q,
        manifest: {
          spec_id: 'release',
          tickets: [
            { id: 'Built', title: 'Built', depends_on: [], verify: ['built'] },
            { id: 'Leaky', title: 'Leaky', depends_on: ['Built'], verify: ['leaky'] },
          ],
        },
      })
      const [file] = co.runs.keys()
      const run = co.runs.get(file)
      await until(async () => {
        const s = await co.status(q)
        if (s.counts.NEEDS_ATTENTION) throw Error(JSON.stringify(s))
        // The lane releases its candidate after the ticket lands, before it goes idle.
        return s.complete && !run.integration
      }, 'complete and idle')
      // The candidate that held only node_modules is gone; the one with a ignored credential stays.
      const kept = await until(async () => {
        const left = await readdir(join(run.root, 'candidates')).catch(() => [])
        return left.length === 1 && left
      }, 'one candidate left')
      const events = run.db.events().filter((e) => e.type === 'checkout_release_kept')
      assert.equal(events.length, 1)
      assert.match(events[0].message, /candidate checkout kept: .*ignored: "local\.env"/)
      assert.equal(events[0].details.kind, 'candidate')
      assert.equal(events[0].details.path, join(run.root, 'candidates', kept[0]))
      assert.equal(await readFile(join(events[0].details.path, 'local.env'), 'utf8'), 'x')

      // dag_cleanup reports what it keeps and why, and records it.
      const first = await co.cleanup(q)
      assert.deepEqual(first.leftovers.map((r) => [r.kind, r.status]), [['candidate', 'skipped']])
      assert.match(first.leftovers[0].reason, /ignored: "local\.env"|local files/)
      assert.equal(await readFile(join(events[0].details.path, 'local.env'), 'utf8'), 'x')
      assert.equal(run.db.events().filter((e) => e.type === 'checkout_swept').length, 1)

      // Tidied, the next dag_cleanup removes the leftover checkout and its node_modules.
      await rm(join(events[0].details.path, 'local.env'))
      const second = await co.cleanup(q)
      assert.deepEqual(second.leftovers.map((r) => [r.kind, r.status]), [['candidate', 'removed']])
      assert.deepEqual(await readdir(join(run.root, 'candidates')), [])
      const third = await co.cleanup(q)
      assert.deepEqual(third.leftovers, [])
      assert.equal((await git(cwd, 'worktree', 'list', '--porcelain')).includes('candidates'), false)
    } finally {
      await co.close()
    }
  },
)

test('the sweep waits while a probe or candidate of the run may be in use', { timeout: limit(60000) }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    checks,
    autoCleanup: false,
    notify: async () => true,
    launch: async (job) => ({ dispose: async () => {}, result: (async () => { await commit(job); return { ok: true } })() }),
  })
  const q = { cwd, parentId: 'captain', runId: 'sweep-wait' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'wait', tickets: [{ id: 'A', title: 'A', depends_on: [], verify: ['built'] }] } })
    const [file] = co.runs.keys()
    const run = co.runs.get(file)
    await until(async () => (await co.status(q)).complete && !run.integration, 'complete and idle')
    run.integration = { final: false }
    const deferred = await co._sweepCheckouts(run)
    assert.deepEqual(deferred.map((r) => r.status), ['skipped'])
    assert.match(deferred[0].reason, /deferred/)
    run.integration = null
    run.verifying.set('A', {})
    assert.match((await co._sweepCheckouts(run))[0].reason, /deferred/)
    run.verifying.delete('A')
    assert.deepEqual(await co._sweepCheckouts(run), [])
  } finally {
    await co.close()
  }
})

test('a final-check probe holding an ignored credential is kept and surfaced; regenerable output alone is not', { timeout: limit(90000) }, async (t) => {
  const cwd = await repo(t)
  const run = async (id, fin) => {
    const co = new Coordinator({
      checks: { fast: [[process.execPath, '-e', 'process.exit(0)']], fin },
      checkMeta: { fast: { files: ['**'], fast: true }, fin: { files: ['**'] } },
      integrationMode: 'end',
      autoCleanup: false,
      notify: async () => true,
      launch: async (job) => ({ dispose: async () => {}, result: (async () => { await commit(job); return { ok: true } })() }),
    })
    const q = { cwd, parentId: 'captain', runId: id }
    try {
      await co.start({ ...q, manifest: { spec_id: id, tickets: [{ id: 'A', title: 'A', depends_on: [], verify: ['fast', 'fin'] }] } })
      const [file] = co.runs.keys()
      const state = co.runs.get(file)
      await until(async () => {
        const s = await co.status(q)
        if (s.counts.NEEDS_ATTENTION || s.diagnostic) throw Error(JSON.stringify(s.diagnostic ?? s.tickets))
        return s.complete && !state.integration
      }, 'complete and idle')
      const left = await readdir(join(state.root, 'probes')).catch(() => [])
      return { events: state.db.events().filter((e) => e.type === 'checkout_release_kept'), left, state, co, q }
    } catch (err) {
      await co.close()
      throw err
    }
  }
  const clean = await run('probe-clean', checks.built)
  try {
    assert.deepEqual(clean.events, [])
    assert.deepEqual(clean.left, [])
  } finally {
    await clean.co.close()
  }
  const leaky = await run('probe-kept', checks.leaky)
  try {
    assert.equal(leaky.events.length, 1)
    assert.equal(leaky.events[0].details.kind, 'probe')
    assert.match(leaky.events[0].message, /probe checkout kept: .*ignored: "local\.env"/)
    assert.equal(leaky.left.length, 1)
    assert.equal(await readFile(join(leaky.state.root, 'probes', leaky.left[0], 'local.env'), 'utf8'), 'x')
  } finally {
    await leaky.co.close()
  }
})

const pinRefs = (cwd) => git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/dsh-agent-teams/candidates')

test('a candidate whose checks fail leaves neither a checkout nor a pin behind', { timeout: limit(90000) }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    checks: { bad: [script('process.exit(3)')] },
    autoCleanup: false,
    maxConflictRetries: 0,
    notify: async () => true,
    launch: async (job) => ({ dispose: async () => {}, result: (async () => { await commit(job); return { ok: true } })() }),
  })
  const q = { cwd, parentId: 'captain', runId: 'candidate-fails' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'fails', tickets: [{ id: 'A', title: 'A', depends_on: [], verify: ['bad'] }] } })
    const [file] = co.runs.keys()
    const run = co.runs.get(file)
    await until(async () => (await co.status(q)).counts.NEEDS_ATTENTION === 1 && !run.integration, 'failed check and idle')
    assert.deepEqual(await readdir(join(run.root, 'candidates')), [])
    assert.equal(await pinRefs(cwd), '')
    assert.equal((await git(cwd, 'worktree', 'list', '--porcelain')).includes('candidates'), false)
    assert.deepEqual(run.db.events().filter((e) => e.type === 'checkout_release_kept'), [])
  } finally {
    await co.close()
  }
})

test('a candidate refused release stays pinned with its checkout, and the failure is in the ledger', { timeout: limit(90000) }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    checks: { leakyBad: [script("fs.writeFileSync('local.env','x');process.exit(3)")] },
    autoCleanup: false,
    maxConflictRetries: 0,
    notify: async () => true,
    launch: async (job) => ({ dispose: async () => {}, result: (async () => { await commit(job); return { ok: true } })() }),
  })
  const q = { cwd, parentId: 'captain', runId: 'candidate-kept' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'kept', tickets: [{ id: 'A', title: 'A', depends_on: [], verify: ['leakyBad'] }] } })
    const [file] = co.runs.keys()
    const run = co.runs.get(file)
    await until(async () => (await co.status(q)).counts.NEEDS_ATTENTION === 1 && !run.integration, 'failed check and idle')
    const left = await readdir(join(run.root, 'candidates'))
    assert.equal(left.length, 1)
    const event = run.db.events().find((e) => e.type === 'checkout_release_kept')
    assert.match(event.message, /ignored: "local\.env"/)
    // The kept checkout keeps its merge pinned, so the commit stays reachable for inspection.
    const head = await git(join(run.root, 'candidates', left[0]), 'rev-parse', 'HEAD')
    assert.equal(await pinRefs(cwd), 'refs/dsh-agent-teams/candidates/' + head)
    // dag_cleanup leaves the pin to its checkout while that stands, and drops neither.
    const first = await co.cleanup(q)
    assert.deepEqual(first.leftovers.map((r) => [r.kind, r.status]), [['candidate', 'skipped']])
    assert.equal(await pinRefs(cwd), 'refs/dsh-agent-teams/candidates/' + head)
  } finally {
    await co.close()
  }
})

test('dag_cleanup drops orphan pins whose commit is integrated, keeps the rest, and waits while checks run', { timeout: limit(90000) }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    checks,
    autoCleanup: false,
    notify: async () => true,
    launch: async (job) => ({ dispose: async () => {}, result: (async () => { await commit(job); return { ok: true } })() }),
  })
  const q = { cwd, parentId: 'captain', runId: 'orphan-pins' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'pins', tickets: [{ id: 'A', title: 'A', depends_on: [], verify: ['built'] }] } })
    const [file] = co.runs.keys()
    const run = co.runs.get(file)
    await until(async () => (await co.status(q)).complete && !run.integration, 'complete and idle')
    const landed = await git(cwd, 'rev-parse', 'integration/orphan-pins')
    const seed = await git(cwd, 'rev-parse', 'main')
    const unreachable = await git(cwd, 'commit-tree', '-m', 'orphan', '-p', seed, seed + '^{tree}')
    const pin = (sha) => 'refs/dsh-agent-teams/candidates/' + sha
    await git(cwd, 'update-ref', pin(landed), landed)
    await git(cwd, 'update-ref', pin(unreachable), unreachable)

    // A run with a probe or candidate in use sweeps nothing, pins included.
    run.integration = { final: false }
    assert.match((await co.cleanup(q)).leftovers[0].reason, /deferred/)
    run.integration = null
    assert.deepEqual((await pinRefs(cwd)).split('\n').sort(), [pin(landed), pin(unreachable)].sort())

    const swept = await co.cleanup(q)
    assert.deepEqual(swept.leftovers.map((r) => [r.kind, r.status, r.path]), [
      ['pin', 'removed', pin(landed)],
      ['pin', 'skipped', pin(unreachable)],
    ].sort((x, y) => (x[2] < y[2] ? -1 : 1)))
    assert.equal(await pinRefs(cwd), pin(unreachable))
    assert.equal(await git(cwd, 'cat-file', '-t', unreachable), 'commit')
    assert.equal(run.db.events().filter((e) => e.type === 'checkout_swept').length, 1)
  } finally {
    await co.close()
  }
})

for (const mode of ['end', 'worker', 'each', 'train']) {
  test(mode + ': a check may not pass on a modified copy or restore it in a later command', { timeout: limit(90000) }, async (t) => {
    const cwd = await repo(t)
    const co = new Coordinator({
      integrationMode: mode,
      checks: {
        fast: [script('process.exit(0)')],
        format: [
          script("fs.writeFileSync('A.txt', 'a')"),
          script("if(fs.readFileSync('A.txt','utf8') !== 'a') process.exit(1); fs.writeFileSync('A.txt', 'A')"),
        ],
      },
      checkMeta: { fast: { files: ['**'], fast: true }, format: { files: ['**'] } },
      launch: async (job) => ({ dispose: async () => {}, result: commit(job).then(() => ({ ok: true })) }),
    })
    const q = { cwd, parentId: 'captain', runId: 'modified-' + mode }
    try {
      await co.start({ ...q, manifest: { spec_id: 'modified', tickets: [{ id: 'A', title: 'A', verify: ['fast', 'format'] }] } })
      const [run] = co.runs.values()
      const status = await until(async () => {
        const s = await co.status(q)
        return (s.complete || s.diagnostic || s.counts.NEEDS_ATTENTION) && !run.integration && !run.verifying.size && s
      }, 'integrity verdict')
      assert.equal(status.complete, false)
      assert.match(status.diagnostic ?? status.tickets[0].message, /HEAD, index or tracked files changed/)
      const events = run.db.events()
      assert.equal(events.some((e) => ['final_verified', 'run_completed', 'worker_verify_finished', 'check_requeued'].includes(e.type)), false)
      assert.equal(events.find((e) => e.type === 'check_finished' && e.details.checkId === 'format').details.ok, false)
      const kept = events.find((e) => e.type === 'checkout_release_kept')
      assert.equal(await readFile(join(kept.details.path, 'A.txt'), 'utf8'), 'a')
      if (mode === 'end') assert.equal(await git(cwd, 'show', 'integration/' + q.runId + ':A.txt'), 'A')
      else assert.equal(await git(cwd, 'rev-parse', 'integration/' + q.runId), await git(cwd, 'rev-parse', 'main'))
    } finally {
      await co.close()
    }
  })
}

test('untracked check logs retain the checkout but do not invalidate the checked revision', { timeout: limit(90000) }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    integrationMode: 'end',
    checks: { log: [script("fs.writeFileSync('build.log', 'log')")] },
    launch: async (job) => ({ dispose: async () => {}, result: commit(job).then(() => ({ ok: true })) }),
  })
  const q = { cwd, parentId: 'captain', runId: 'logs' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'logs', tickets: [{ id: 'A', title: 'A', verify: ['log'] }] } })
    const [run] = co.runs.values()
    await until(async () => {
      const s = await co.status(q)
      if (s.diagnostic || s.counts.NEEDS_ATTENTION) throw Error(JSON.stringify(s.tickets))
      return s.complete && !run.integration
    }, 'completed despite cleanup warning')
    const kept = run.db.events().filter((e) => e.type === 'checkout_release_kept')
    assert.deepEqual(kept.map((e) => e.details.kind), ['candidate', 'probe'])
    for (const e of kept) assert.equal(await readFile(join(e.details.path, 'build.log'), 'utf8'), 'log')
  } finally {
    await co.close()
  }
})
