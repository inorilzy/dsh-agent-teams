import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { Coordinator } from '../src/coordinator.mjs'
import { readLedger } from '../src/dashboard.mjs'
import { dispatchForTicket, dispatchIdentity, latestDispatches } from '../src/dispatch.mjs'
import * as git from '../src/git.mjs'
import { normalizeManifest, RunStore } from '../src/store.mjs'

const exec = promisify(execFile)
const syncGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const checks = { syntax: [[process.execPath, '--check', 'module.mjs']] }

async function until(check) {
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(20)
  }
  throw Error('Dispatch recovery did not settle')
}

async function fixture(t, { phase = 'claimed', stopped = false, completed = false, mode = 'active', legacy = false, invalid = false, changedChecks = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-dispatch-')), cwd = join(dir, 'repo')
  mkdirSync(cwd)
  syncGit(cwd, 'init', '-q', '--initial-branch=main')
  syncGit(cwd, 'config', 'user.name', 'Dispatch test')
  syncGit(cwd, 'config', 'user.email', 'dispatch@test.invalid')
  syncGit(cwd, 'config', 'commit.gpgSign', 'false')
  writeFileSync(join(cwd, 'seed'), 'seed\n')
  syncGit(cwd, 'add', 'seed'); syncGit(cwd, 'commit', '-qm', 'seed')
  const repo = await git.repoInfo(cwd), runId = 'dispatch', parentId = 'captain'
  const ref = 'refs/heads/integration/' + runId, base = await git.initIntegration(repo, ref, 'main')
  const file = join(repo.commonDir, 'dsh-agent-teams', 'runs', runId, 'state.sqlite')
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(join(dirname(file), 'initialized'), base)
  const db = new RunStore(file)
  db.init({ runId, parentId, ref, repo, baseSha: base,
    manifest: normalizeManifest({ specId: 'dispatch', baseRef: 'main', integration: { mode: 'each' }, tickets: [{ id: 'A', title: 'Module', verify: ['syntax'] }] }, checks),
    policyHash: createHash('sha256').update(JSON.stringify([['syntax', checks.syntax]])).digest('hex'),
  })
  const row = db.claim('A', { baseSha: base, childId: 'old-child', path: join(dir, 'worker'), branch: 'ticket/dispatch/a', ...(!legacy && { dispatchVersion: 1 }) })
  const identity = dispatchIdentity(runId, row)
  if (phase !== 'claimed' || completed) await git.prepareWorktree(repo, row.path, row.branch, base)
  if (phase !== 'claimed') assert.ok(db.recordDispatch('A', identity, 'workspace_ready'))
  if (['launch_requested', 'acknowledged'].includes(phase)) assert.ok(db.recordDispatch('A', identity, 'launch_requested'))
  if (phase === 'acknowledged') assert.ok(db.recordDispatch('A', identity, 'acknowledged', 'host-message'))
  if (completed) {
    writeFileSync(join(row.path, 'module.mjs'), invalid ? 'export default (\n' : 'export default 1\n')
    syncGit(row.path, 'add', 'module.mjs')
    syncGit(row.path, 'commit', '-qm', 'Done\n\nDAG-Run: dispatch\nDAG-Ticket: A\nDAG-Attempt: 1\nDAG-Complete: yes')
  }
  if (mode !== 'active') db.setMode(mode)
  db.close()
  const evidence = { launches: 0, stopped }
  const coordinator = new Coordinator({ checks: changedChecks ? { syntax: [[process.execPath, '-e', 'process.exit(0)']] } : checks, autoCleanup: false,
    canRetry: async ({ childId }) => childId === row.childId && evidence.stopped,
    launch: async (input) => {
      evidence.launches++
      writeFileSync(join(input.cwd, 'module.mjs'), 'export default 2\n')
      await exec('git', ['add', 'module.mjs'], { cwd: input.cwd })
      await exec('git', ['commit', '-qm', `Done\n\nDAG-Run: dispatch\nDAG-Ticket: A\nDAG-Attempt: ${input.attempt}\nDAG-Complete: yes`], { cwd: input.cwd })
      return { messageId: 'new-message', result: Promise.resolve({ ok: true }), dispose: async () => {} }
    },
  })
  t.after(async () => { await coordinator.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) })
  return { coordinator, query: { cwd, runId, parentId }, file, row, identity, evidence, repo, ref, base }
}

for (const phase of ['claimed', 'workspace_ready']) test(`restart safely replays ${phase} once on the frozen base`, async (t) => {
  const f = await fixture(t, { phase })
  const done = await until(async () => { const s = await f.coordinator.status(f.query); return s.complete && s })
  assert.equal(f.evidence.launches, 1)
  assert.equal(done.tickets[0].attempt, 2)
  assert.equal(done.tickets[0].baseSha, f.base)
  assert.equal(done.tickets[0].dispatch.phase, 'acknowledged')
  assert.equal(done.tickets[0].dispatch.messageId, 'new-message')
  const db = new RunStore(f.file)
  try { assert.equal(db.events().filter((e) => e.type === 'dispatch_reconciled' && e.details.outcome === 'not_started').length, 1) }
  finally { db.close() }
})

for (const phase of ['launch_requested', 'acknowledged']) test(`restart never duplicates an uncertain ${phase} activation`, async (t) => {
  const f = await fixture(t, { phase, completed: true })
  const s = await f.coordinator.status(f.query)
  assert.equal(s.tickets[0].status, 'NEEDS_ATTENTION')
  assert.equal(s.tickets[0].dispatch.outcome, 'uncertain')
  assert.equal(f.evidence.launches, 0)
  assert.equal(await git.resolveRef(f.repo, f.ref), f.base)
})

test('restart adopts a confirmed stopped completion and still performs integration checks', async (t) => {
  const f = await fixture(t, { phase: 'launch_requested', stopped: true, completed: true })
  const done = await until(async () => { const s = await f.coordinator.status(f.query); return s.complete && s })
  assert.equal(f.evidence.launches, 0)
  assert.equal(done.tickets[0].attempt, 1)
  assert.equal(done.tickets[0].dispatch.outcome, 'completion_adopted')
  const cold = readLedger(f.file, { runId: 'dispatch', parentId: 'captain' }, true, 4)
  assert.deepEqual(cold.tickets[0].dispatch, done.tickets[0].dispatch)
  const db = new RunStore(f.file)
  try { assert.ok(db.events().some((e) => e.type === 'check_finished' && e.details.ok)) }
  finally { db.close() }
})

test('a stopped activation without completion evidence stays available for explicit repair', async (t) => {
  const f = await fixture(t, { phase: 'acknowledged', stopped: true })
  const s = await f.coordinator.status(f.query)
  assert.equal(s.tickets[0].status, 'NEEDS_ATTENTION')
  assert.match(s.tickets[0].message, /no valid completion commit/)
  assert.equal(f.evidence.launches, 0)
})

test('recovered completion cannot bypass failed checks and prelaunch replay cannot bypass policy drift', async (t) => {
  const f = await fixture(t, { phase: 'acknowledged', stopped: true, completed: true, invalid: true })
  const failed = await until(async () => {
    const s = await f.coordinator.status(f.query)
    return s.tickets[0].status === 'NEEDS_ATTENTION' && s
  })
  assert.equal(failed.complete, false)
  assert.equal(f.evidence.launches, 0)
  assert.equal(await git.resolveRef(f.repo, f.ref), f.base)
  const changed = await fixture(t, { changedChecks: true })
  const held = await changed.coordinator.status(changed.query)
  assert.equal(held.tickets[0].status, 'NEEDS_ATTENTION')
  assert.ok(held.diagnostic)
  assert.equal(changed.evidence.launches, 0)
})

test('paused recovery does not launch or publish; cancelled recovery never requeues', async (t) => {
  for (const mode of ['paused', 'cancelled']) {
    const f = await fixture(t, { mode })
    const s = await f.coordinator.status(f.query)
    assert.equal(s.mode, mode)
    assert.equal(f.evidence.launches, 0)
    assert.equal(s.tickets[0].status, mode === 'paused' ? 'PENDING' : 'NEEDS_ATTENTION')
    assert.equal(await git.resolveRef(f.repo, f.ref), f.base)
  }
  const f = await fixture(t, { mode: 'paused', phase: 'acknowledged', stopped: true, completed: true })
  const s = await f.coordinator.status(f.query)
  assert.equal(s.tickets[0].status, 'SUBMITTED')
  assert.equal(await git.resolveRef(f.repo, f.ref), f.base)
})

test('legacy claims remain conservative and dispatch writes reject stale identities or phase regression', async (t) => {
  const legacy = await fixture(t, { legacy: true, stopped: true, completed: true })
  const old = await legacy.coordinator.status(legacy.query)
  assert.equal(old.tickets[0].status, 'NEEDS_ATTENTION')
  assert.equal(old.tickets[0].dispatch, null)
  assert.equal(legacy.evidence.launches, 0)
  const f = await fixture(t)
  const db = new RunStore(f.file)
  try {
    const revision = db.revision()
    for (const [key, value] of [['runId', 'other'], ['ticketId', 'other'], ['attempt', 99], ['childId', 'other'], ['lease', 'other']])
      assert.equal(db.recordDispatch('A', { ...f.identity, [key]: value }, 'workspace_ready'), false)
    assert.equal(db.recordDispatch('A', f.identity, 'acknowledged'), false)
    assert.ok(db.recordDispatch('A', f.identity, 'workspace_ready'))
    assert.ok(db.recordDispatch('A', f.identity, 'launch_requested'))
    assert.equal(db.recordDispatch('A', f.identity, 'workspace_ready'), false)
    assert.equal(db.reconcileDispatch('A', f.identity, { outcome: 'not_started', message: 'unsafe replay' }), false)
    assert.equal(db.revision(), revision)
    assert.equal(dispatchForTicket(latestDispatches(db.events()), { ...f.row, attempt: 2 }), null)
  } finally { db.close() }
})

test('failed launch acknowledgement disposes the acquired handle before releasing its worker slot', async (t) => {
  const f = await fixture(t)
  const completion = Promise.withResolvers(), disposing = Promise.withResolvers(), stopped = Promise.withResolvers()
  let disposed = 0
  f.coordinator.launch = async () => {
    f.evidence.launches++
    const writer = new DatabaseSync(f.file)
    try {
      writer.exec("CREATE TRIGGER reject_ack BEFORE INSERT ON events WHEN NEW.type='dispatch_phase' AND json_extract(NEW.details,'$.phase')='acknowledged' BEGIN SELECT RAISE(ABORT,'acknowledgement write failure'); END")
    } finally { writer.close() }
    return {
      messageId: 'started-child', result: completion.promise,
      dispose: async () => {
        disposed++
        disposing.resolve()
        completion.reject(new Error('Child stopped before the coordinator awaited its result'))
        await stopped.promise
      },
    }
  }
  try {
    await f.coordinator.status(f.query)
    await until(() => disposed > 0)
    await disposing.promise
    // Let the child's rejection surface while shutdown is still in flight.
    // node:test also fails this test if that rejection is left unobserved.
    await sleep(0)
    assert.equal(f.coordinator.activeCount, 1)
    assert.equal([...f.coordinator.runs.values()][0].work.size, 1)
    assert.equal((await f.coordinator.status(f.query)).tickets[0].status, 'RUNNING')
  } finally { stopped.resolve() }
  const failed = await until(async () => {
    const s = await f.coordinator.status(f.query)
    return s.tickets[0].status === 'NEEDS_ATTENTION' && f.coordinator.activeCount === 0 && s
  })
  assert.match(failed.tickets[0].message, /acknowledgement write failure/)
  assert.equal(failed.tickets[0].dispatch.phase, 'launch_requested')
  assert.equal(f.evidence.launches, 1)
  assert.equal(disposed, 1)
  assert.equal([...f.coordinator.runs.values()][0].work.size, 0)
  await f.coordinator.close()
  assert.equal(disposed, 1)
})
