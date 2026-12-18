import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import * as gitMod from '../src/git.mjs'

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
  const wait = new Promise((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-session-ro-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, cwd }
}

async function commit(job, file = job.ticketId + '.txt', content = job.ticketId + '\n') {
  await writeFile(join(job.cwd, file), content)
  await git(job.cwd, 'add', '--', file)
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
    const value = await check()
    if (value) return value
    await sleep(30)
  }
  throw new Error('Timeout: ' + label)
}

test(
  'different parentId sessions each reach full maxWorkers and run verifier (maxConcurrent: 1) concurrently',
  { timeout: limit(120000) },
  async (t) => {
    const { cwd } = await repo(t)
    const holds = new Map()
    const running = new Set()
    const co = new Coordinator({
      maxWorkers: 2,
      autoCleanup: false,
      agents: {
        implementer: { name: '实现者', instructions: 'Implement.', maxConcurrent: 0 },
        verifier: { name: '验收员', instructions: 'Verify.', maxConcurrent: 1 },
      },
      launch: async (job) => {
        const key = job.runId + ':' + job.ticketId
        running.add(key)
        const h = gate()
        holds.set(key, h)
        return {
          dispose: async () => {},
          result: (async () => {
            try {
              await h.wait
              await commit(job)
              return { ok: true }
            } finally {
              running.delete(key)
            }
          })(),
        }
      },
    })
    try {
      const qA = { cwd, parentId: 'session-a', runId: 'run-a' }
      const qB = { cwd, parentId: 'session-b', runId: 'run-b' }
      const makeManifest = (specId) => ({
        spec_id: specId,
        tickets: [
          { id: 'V1', title: 'V1', agent: 'verifier' },
          { id: 'I1', title: 'I1', agent: 'implementer' },
          { id: 'I2', title: 'I2', agent: 'implementer' },
        ],
      })
      await co.start({ ...qA, manifest: makeManifest('spec-a') })
      await co.start({ ...qB, manifest: makeManifest('spec-b') })

      await until(() => running.size === 4, 'both sessions reach full maxWorkers=2 concurrently (total 4)')
      assert.ok(running.has('run-a:V1'), 'session-a verifier is running')
      assert.ok(running.has('run-b:V1'), 'session-b verifier is running concurrently despite maxConcurrent=1')
      assert.equal(co.activeCount, 4)

      const sA = await co.status(qA)
      const sB = await co.status(qB)
      assert.equal(sA.concurrency.sessionActive, 2)
      assert.equal(sA.concurrency.sessionLimit, 2)
      assert.deepEqual(sA.concurrency.roleActive, { verifier: 1, implementer: 1 })
      assert.deepEqual(sA.concurrency.roleLimits, { verifier: 1 })
      assert.equal(sB.concurrency.sessionActive, 2)
      assert.deepEqual(sB.concurrency.roleActive, { verifier: 1, implementer: 1 })

      for (const h of holds.values()) h.release()
      await until(async () => {
        for (const h of holds.values()) h.release()
        const [a, b] = await Promise.all([co.status(qA), co.status(qB)])
        return a.complete && b.complete
      }, 'both isolated sessions complete')
      assert.equal(co.activeByParent.size, 0, 'zero session counters cleaned up')
      assert.equal(co.activeByParentAgent.size, 0, 'zero role counters cleaned up')
    } finally {
      for (const h of holds.values()) h.release()
      await co.close()
    }
  },
)

test(
  'same parentId runs share maxWorkers and verifier cap, and slot release wakes only same-session runs',
  { timeout: limit(120000) },
  async (t) => {
    const { cwd } = await repo(t)
    const holds = new Map()
    const started = []
    const co = new Coordinator({
      maxWorkers: 2,
      autoCleanup: false,
      agents: {
        verifier: { name: '验收员', instructions: 'Verify.', maxConcurrent: 1 },
        implementer: { name: '实现者', instructions: 'Implement.' },
      },
      launch: async (job) => {
        const key = job.runId + ':' + job.ticketId
        started.push(key)
        const h = gate()
        holds.set(key, h)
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
      const q1 = { cwd, parentId: 'same-parent', runId: 'same-1' }
      const q2 = { cwd, parentId: 'same-parent', runId: 'same-2' }
      const qOther = { cwd, parentId: 'other-parent', runId: 'other-1' }
      await co.start({
        ...q1,
        manifest: {
          spec_id: 'same-1',
          tickets: [
            { id: 'V1', title: 'V1', agent: 'verifier' },
            { id: 'I1', title: 'I1', agent: 'implementer' },
          ],
        },
      })
      await until(() => started.length === 2, 'same-1 fills session maxWorkers=2 and verifier=1')

      await co.start({
        ...q2,
        manifest: {
          spec_id: 'same-2',
          tickets: [
            { id: 'V2', title: 'V2', agent: 'verifier' },
            { id: 'I2', title: 'I2', agent: 'implementer' },
          ],
        },
      })
      await co.start({
        ...qOther,
        manifest: { spec_id: 'other-1', tickets: [{ id: 'O1', title: 'O1', agent: 'implementer' }] },
      })
      await until(() => started.includes('other-1:O1'), 'other-1 starts independently')
      await sleep(100)
      assert.equal(started.includes('same-2:V2'), false)
      assert.equal(started.includes('same-2:I2'), false)

      const s2Before = await co.status(q2)
      const byId2 = new Map(s2Before.tickets.map((x) => [x.id, x]))
      // role-capacity takes precedence over session-capacity when verifier is saturated
      assert.deepEqual(byId2.get('V2').waitReason, { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 })
      assert.deepEqual(byId2.get('I2').waitReason, { kind: 'session-capacity', active: 2, limit: 2 })

      // Instrument _wake to verify releasing same-1:I1 wakes ONLY same-parent runs, never other-parent
      const wokenParents = []
      const origWake = co._wake.bind(co)
      co._wake = (run) => {
        wokenParents.push(run.parentId)
        return origWake(run)
      }

      holds.get('same-1:I1').release()
      await until(() => started.includes('same-2:I2'), 'releasing I1 unblocks I2 in same-2 while V2 stays blocked by V1')
      await sleep(100)
      assert.equal(started.includes('same-2:V2'), false, 'V2 still waits on verifier cap 1/1')
      assert.ok(wokenParents.includes('same-parent'), 'same-parent runs were woken')
      assert.equal(wokenParents.includes('other-parent'), false, 'other-parent was NOT woken on same-parent slot release')

      co._wake = origWake

      holds.get('same-1:V1').release()
      await until(() => started.includes('same-2:V2'), 'releasing V1 unblocks V2 in same-2')

      for (const h of holds.values()) h.release()
      await until(async () => {
        for (const h of holds.values()) h.release()
        const [a, b, c] = await Promise.all([co.status(q1), co.status(q2), co.status(qOther)])
        return a.complete && b.complete && c.complete
      }, 'all runs complete')
    } finally {
      for (const h of holds.values()) h.release()
      await co.close()
    }
  },
)

test(
  'live snapshot exposes concurrency, presets[].maxConcurrent, and per-ticket waitReason while other tickets are RUNNING',
  { timeout: limit(120000) },
  async (t) => {
    const { cwd } = await repo(t)
    const holds = new Map()
    const triggerHostCap = gate()
    let failCapacityOnce = true
    let hostCapEntered = false
    let peerBlockedLaunched = false
    const co = new Coordinator({
      maxWorkers: 2,
      autoCleanup: false,
      agents: {
        implementer: { name: '实现者', instructions: 'Implement.' },
        verifier: { name: '验收员', instructions: 'Verify.', maxConcurrent: 1 },
      },
      launch: async (job) => {
        if (job.runId === 'host-cap' && job.ticketId === 'H1' && failCapacityOnce) {
          failCapacityOnce = false
          hostCapEntered = true
          await triggerHostCap.wait
          const err = new Error('Too many active subagents')
          err.code = 'ACTIVATION_LIMIT_REACHED'
          throw err
        }
        if (job.runId === 'host-cap-peer' && job.ticketId === 'HP1') {
          peerBlockedLaunched = true
        }
        const key = job.runId + ':' + job.ticketId
        const h = gate()
        holds.set(key, h)
        return {
          dispose: async () => {},
          result: (async () => {
            await h.wait
            if (job.readOnly) return { ok: true, detail: 'Read-only ok ' + job.ticketId }
            await commit(job)
            return { ok: true }
          })(),
        }
      },
    })
    try {
      const q = { cwd, parentId: 'cap-view', runId: 'wait-reasons' }
      await co.start({
        ...q,
        manifest: {
          spec_id: 'wait-reasons',
          tickets: [
            { id: 'V1', title: 'V1', agent: 'verifier' },
            { id: 'I1', title: 'I1', agent: 'implementer' },
            { id: 'V2', title: 'V2', agent: 'verifier' },
            { id: 'I2', title: 'I2', agent: 'implementer' },
            { id: 'DEP', title: 'DEP', agent: 'implementer', depends_on: ['I1', 'V1'] },
          ],
        },
      })
      await until(() => holds.has('wait-reasons:V1') && holds.has('wait-reasons:I1'), 'V1 and I1 running')

      const snap = await co.status(q)
      assert.deepEqual(snap.concurrency, {
        sessionActive: 2,
        sessionLimit: 2,
        runActive: 2,
        runLimit: null,
        roleActive: { verifier: 1, implementer: 1 },
        roleLimits: { verifier: 1 },
        hostCapacityUntil: 0,
      })
      const presetMap = new Map(snap.presets.map((p) => [p.id, p]))
      assert.equal(presetMap.get('verifier').maxConcurrent, 1)
      assert.equal(presetMap.get('implementer').maxConcurrent, 0)

      const byId = new Map(snap.tickets.map((x) => [x.id, x]))
      assert.equal(byId.get('V1').status, 'RUNNING')
      assert.equal(byId.get('V1').waitReason, null)
      assert.equal(byId.get('I1').status, 'RUNNING')
      assert.equal(byId.get('I1').waitReason, null)
      assert.deepEqual(byId.get('V2').waitReason, { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 })
      assert.deepEqual(byId.get('I2').waitReason, { kind: 'session-capacity', active: 2, limit: 2 })
      assert.deepEqual(byId.get('DEP').waitReason, { kind: 'dependencies', done: 0, total: 2 })

      // Host capacity cooldown (ACTIVATION_LIMIT_REACHED) is isolated per parentId and surfaces host-capacity waitReason.
      // Open both host-session runs before triggering the 1s cooldown so slow git worktree init never outruns the window.
      const qHost = { cwd, parentId: 'host-session', runId: 'host-cap' }
      const qHostPeer = { cwd, parentId: 'host-session', runId: 'host-cap-peer' }
      await co.start({
        ...qHost,
        manifest: { spec_id: 'host-cap', tickets: [{ id: 'H1', title: 'H1', kind: 'readonly' }] },
      })
      await until(() => hostCapEntered, 'H1 entered launch')
      await co.start({
        ...qHostPeer,
        manifest: {
          spec_id: 'host-cap-peer',
          tickets: [
            { id: 'HP0', title: 'HP0', kind: 'readonly' },
            { id: 'HP1', title: 'HP1', kind: 'readonly' },
          ],
        },
      })
      await until(() => holds.has('host-cap-peer:HP0'), 'HP0 occupies second host-session slot while HP1 stays queued')
      assert.equal(peerBlockedLaunched, false, 'HP1 stays queued while host-session is at 2/2')

      const hostFile = [...co.runs.keys()].find((f) => f.includes('host-cap') && !f.includes('host-cap-peer'))
      const peerFile = [...co.runs.keys()].find((f) => f.includes('host-cap-peer'))
      const capFile = [...co.runs.keys()].find((f) => f.includes('wait-reasons'))

      // Trigger ACTIVATION_LIMIT_REACHED on H1 and inspect live snapshots immediately via peek()
      triggerHostCap.release()
      await until(() => (co.peek(hostFile)?.concurrency?.hostCapacityUntil ?? 0) > Date.now(), 'host cooldown active')
      const sHost = co.peek(hostFile)
      const sPeer = co.peek(peerFile)
      const sCap = co.peek(capFile)
      assert.equal(sHost.tickets[0].waitReason?.kind, 'host-capacity')
      assert.equal(sHost.runDiagnosis?.kind, 'host-capacity')
      // Same parentId peer run observes the same hostCapacityUntil cooldown even while HP0 is RUNNING
      assert.ok(sPeer.concurrency.hostCapacityUntil > Date.now(), 'same-parent peer sees host cooldown')
      const hp1 = sPeer.tickets.find((x) => x.id === 'HP1')
      assert.equal(hp1.waitReason?.kind, 'host-capacity')
      assert.equal(peerBlockedLaunched, false, 'HP1 does not launch during shared host-session cooldown')
      // Different parentId is completely unaffected by host-session cooldown
      assert.equal(sCap.concurrency.hostCapacityUntil, 0)

      for (const h of holds.values()) h.release()
      await until(async () => {
        for (const h of holds.values()) h.release()
        const [a, b, c] = await Promise.all([co.status(q), co.status(qHost), co.status(qHostPeer)])
        return a.complete && b.complete && c.complete
      }, 'all runs complete after cooldown')
    } finally {
      triggerHostCap.release()
      for (const h of holds.values()) h.release()
      await co.close()
    }
  },
)

test(
  'read-only ticket runs via detached probe with readOnly auth, diff context, report.md, model handoff, untouched tipSha, immediate cleanup, and endMode completion',
  { timeout: limit(120000) },
  async (t) => {
    const { cwd } = await repo(t)
    const repoInfo = await gitMod.repoInfo(cwd)
    const launched = new Map()
    const authRecords = new Map()
    const longReport = '# Review Findings\n\n' + 'Line of detailed review analysis.\n'.repeat(200) // > 4096 bytes
    let dirtyFirstAttempt = true
    const notices = []

    const co = new Coordinator({
      maxWorkers: 2,
      autoCleanup: false,
      integrationMode: 'end',
      notify: async (n) => (notices.push(n.text), true),
      agents: {
        implementer: { name: '实现者', instructions: 'Implement.', provider: 'acme', model: 'coder-1' },
        reviewer: { name: '审查', instructions: 'Review.', provider: 'acme', model: 'rev-1' },
      },
      launch: async (job) => {
        launched.set(job.ticketId + '#' + job.attempt, job)
        const authPath = join(repoInfo.commonDir, 'dsh-agent-teams', 'children', job.childId + '.json')
        authRecords.set(job.ticketId + '#' + job.attempt, JSON.parse(await readFile(authPath, 'utf8')))
        return {
          dispose: async () => {},
          result: (async () => {
            if (job.ticketId === 'IMPL') {
              await commit(job, 'feature.js', 'export const answer = 42\n')
              return { ok: true, detail: JSON.stringify({ summary: 'Added feature.js' }) }
            }
            if (job.ticketId === 'REV') {
              if (dirtyFirstAttempt) {
                dirtyFirstAttempt = false
                // Violate read-only invariant -> coordinator must refuse completion and keep probe dirty
                await writeFile(join(job.cwd, 'illegal.txt'), 'nope\n')
                return { ok: true, detail: 'Attempted write' }
              }
              return { ok: true, detail: longReport }
            }
            if (job.ticketId === 'FOLLOW') {
              await commit(job, 'follow.txt', 'synthesized\n')
              return { ok: true, detail: 'done' }
            }
            return { ok: true, detail: 'Read-only explore report' }
          })(),
        }
      },
    })
    try {
      // 1. Code ticket -> read-only review ticket (first attempt dirties probe -> retry succeeds) -> downstream code ticket
      const q = { cwd, parentId: 'ro-parent', runId: 'ro-flow' }
      await co.start({
        ...q,
        manifest: {
          spec_id: 'ro-flow',
          tickets: [
            { id: 'IMPL', title: 'Implement feature', agent: 'implementer' },
            { id: 'REV', title: 'Review feature', kind: 'review', agent: 'reviewer', depends_on: ['IMPL'] },
            { id: 'FOLLOW', title: 'Follow up', agent: 'implementer', depends_on: ['REV'] },
          ],
        },
      })

      // First attempt of REV modified the probe -> must fail to NEEDS_ATTENTION, NOT INTEGRATED
      const afterDirty = await until(async () => {
        const s = await co.status(q)
        const rev = s.tickets.find((x) => x.id === 'REV')
        return rev.status === 'NEEDS_ATTENTION' ? s : null
      }, 'REV attempt 1 refused because probe was modified')
      const implTip = afterDirty.verifiedSha
      const revAttempt1 = afterDirty.tickets.find((x) => x.id === 'REV')
      assert.match(revAttempt1.message, /modified|local files/i)
      assert.equal(revAttempt1.branch, null)
      assert.equal(revAttempt1.readOnly, true)
      assert.equal(authRecords.get('REV#1').readOnly, true)
      assert.equal(authRecords.get('IMPL#1').readOnly, undefined)

      // Retry REV -> fresh probe, no stampedSource check, succeeds without git commit or tipSha advance
      await co.retry({ ...q, id: 'REV' })
      await until(async () => (await co.status(q)).complete, 'ro-flow completes')
      const done = await co.status(q)
      const revRow = done.tickets.find((x) => x.id === 'REV')
      assert.equal(revRow.status, 'INTEGRATED')
      assert.equal(revRow.branch, null)
      assert.equal(revRow.landedSha, implTip, 'read-only ticket records reviewedSha without advancing tipSha')
      assert.equal(revRow.sourceSha, implTip)
      assert.equal(revRow.cleanup, 'cleaned', 'read-only probe cleaned immediately')
      assert.equal(await exists(revRow.path), false, 'read-only probe removed from disk immediately')

      // Verify read-only prompt had diff context and omitted Git commit trailers
      const revJob = launched.get('REV#2')
      assert.equal(revJob.readOnly, true)
      assert.equal(revJob.branch, null)
      assert.match(revJob.prompt, /Read-only diff context/)
      assert.match(revJob.prompt, /feature\.js/)
      assert.doesNotMatch(revJob.prompt, /DAG-Complete: yes/)

      // Verify full > 4 KiB report.md artifact persisted and passed to downstream FOLLOW with model label
      const reportArt = done.artifacts.find((a) => a.ticketId === 'REV' && a.name === 'report.md')
      assert.ok(reportArt, 'built-in report.md artifact persisted')
      assert.ok(reportArt.size > 4096, 'report.md preserves full output beyond 4 KiB handoff cap')
      const exported = await co.artifact({ ...q, id: reportArt.artifactId })
      assert.equal(await readFile(exported.path, 'utf8'), longReport.trim())

      const followJob = launched.get('FOLLOW#1')
      assert.match(followJob.prompt, /"model":"acme\/rev-1"/)
      assert.match(followJob.prompt, /"readOnly":true/)
      assert.ok(followJob.prompt.includes(reportArt.artifactId), 'downstream handoff includes report.md artifactId')

      // Appending a read-only audit ticket AFTER endMode final_verified must announce completion without changing tipSha
      const tipBeforeAudit = done.verifiedSha
      const noticesBefore = notices.length
      await co.add({ ...q, tickets: [{ id: 'AUDIT', title: 'Post-final audit', kind: 'audit', agent: 'reviewer' }] })
      await until(async () => {
        const s = await co.status(q)
        return s.tickets.find((x) => x.id === 'AUDIT')?.status === 'INTEGRATED' && notices.length > noticesBefore
      }, 'post-final read-only audit completes and announces in endMode')
      const afterAudit = await co.status(q)
      assert.equal(afterAudit.verifiedSha, tipBeforeAudit, 'tipSha untouched by post-final read-only audit')
      assert.equal(afterAudit.complete, true)

      // 2. Pure read-only run in endMode completes cleanly without any commits
      const qPure = { cwd, parentId: 'ro-parent', runId: 'pure-ro' }
      const seedSha = await git(cwd, 'rev-parse', 'main')
      await co.start({
        ...qPure,
        manifest: {
          spec_id: 'pure-ro',
          tickets: [{ id: 'EXP', title: 'Explore repo', kind: 'explore', agent: 'reviewer' }],
        },
      })
      await until(async () => (await co.status(qPure)).complete, 'pure read-only run completes in endMode')
      const pureSnap = await co.status(qPure)
      assert.equal(pureSnap.verifiedSha, seedSha)
      assert.equal(pureSnap.tickets[0].cleanup, 'cleaned')
    } finally {
      await co.close()
    }
  },
)

test(
  'manifest models fan-out and approve() cloneOf fan-out run distinct sibling models, rewire synthesis, validate routes, and preserve dag_add routes',
  { timeout: limit(120000) },
  async (t) => {
    const { cwd } = await repo(t)
    const launched = new Map()
    const validatedBatches = []

    const co = new Coordinator({
      maxWorkers: 4,
      autoCleanup: false,
      requireApproval: true,
      agents: {
        reviewer: { name: '审查', instructions: 'Review.', provider: 'acme', model: 'default-rev' },
        architect: { name: '架构', instructions: 'Synthesize.', provider: 'acme', model: 'arch-1' },
      },
      validateRoutes: async (tickets) => {
        validatedBatches.push(tickets.map((x) => ({ id: x.id, model: x.agentSpec?.model ?? '' })))
        for (const item of tickets) {
          if (item.agentSpec?.model === 'bad-model') throw new Error('Unknown model bad-model')
        }
      },
      launch: async (job) => {
        launched.set(job.runId + ':' + job.ticketId, job)
        return {
          dispose: async () => {},
          result: (async () => {
            if (job.readOnly) {
              return {
                ok: true,
                detail: 'Report from ' + job.ticketId + ' using ' + (job.agentOptions?.model ?? 'inherit'),
              }
            }
            await commit(job)
            return { ok: true, detail: 'Committed ' + job.ticketId }
          })(),
        }
      },
    })
    try {
      // Part A: Manifest declarative `models` fan-out
      const qMan = { cwd, parentId: 'fanout-parent', runId: 'manifest-fanout' }
      const stagedMan = await co.start({
        ...qMan,
        manifest: {
          spec_id: 'manifest-fanout',
          tickets: [
            {
              id: 'REV',
              title: 'Multi-model review',
              kind: 'review',
              agent: 'reviewer',
              models: [
                { id: 'REV-m1', provider: 'acme', model: 'model-alpha', label: 'Alpha' },
                { id: 'REV-m2', provider: 'beta', model: 'model-beta', label: 'Beta' },
              ],
            },
            {
              id: 'SYNTH',
              title: 'Synthesize reviews',
              kind: 'readonly',
              agent: 'architect',
              depends_on: ['REV'],
            },
          ],
        },
      })
      const manFile = [...co.runs.keys()].find((f) => f.includes('manifest-fanout'))
      assert.deepEqual(stagedMan.tickets.map((x) => x.id), ['REV-m1', 'REV-m2', 'SYNTH'])
      assert.deepEqual(stagedMan.tickets.find((x) => x.id === 'SYNTH').dependsOn, ['REV-m1', 'REV-m2'])
      await co.approve(manFile, [], { revision: stagedMan.revision })
      await until(async () => (await co.status(qMan)).complete, 'manifest-fanout completes')

      assert.deepEqual(launched.get('manifest-fanout:REV-m1').agentOptions, { provider: 'acme', model: 'model-alpha' })
      assert.deepEqual(launched.get('manifest-fanout:REV-m2').agentOptions, { provider: 'beta', model: 'model-beta' })
      const synthPromptA = launched.get('manifest-fanout:SYNTH').prompt
      assert.match(synthPromptA, /"model":"acme\/model-alpha"/)
      assert.match(synthPromptA, /"model":"beta\/model-beta"/)
      assert.match(synthPromptA, /"fanoutFrom":"REV"/)

      // Part B: Plan Review `approve()` `cloneOf` fan-out + route validation + dag_add explicit route preservation
      const qClone = { cwd, parentId: 'fanout-parent', runId: 'approve-clone' }
      const stagedClone = await co.start({
        ...qClone,
        manifest: {
          spec_id: 'approve-clone',
          tickets: [
            { id: 'AUD', title: 'Security audit', kind: 'audit', agent: 'reviewer' },
            { id: 'SUM', title: 'Summarize audit', kind: 'readonly', agent: 'architect', depends_on: ['AUD'] },
          ],
        },
      })
      const cloneFile = [...co.runs.keys()].find((f) => f.includes('approve-clone'))

      // Rejects invalid cloneOf target, duplicate ID (case-insensitive), and invalid cloned route
      await assert.rejects(
        co.approve(cloneFile, [{ id: 'AUD-2', cloneOf: 'NOPE', provider: 'p', model: 'm2' }], { revision: stagedClone.revision }),
        /cloneOf must reference an existing staged ticket ID/,
      )
      await assert.rejects(
        co.approve(cloneFile, [{ id: 'aud', cloneOf: 'AUD', provider: 'p', model: 'm2' }], { revision: stagedClone.revision }),
        /Duplicate ticket ID/,
      )
      await assert.rejects(
        co.approve(cloneFile, [{ id: 'AUD-bad', cloneOf: 'AUD', provider: 'p', model: 'bad-model' }], { revision: stagedClone.revision }),
        /Unknown model bad-model/,
      )
      assert.equal((await co.status(qClone)).mode, 'staged', 'failed approval leaves run staged')

      // Valid cloneOf approval expands AUD into AUD + AUD-m2 and rewires SUM.dependsOn
      const approvedClone = await co.approve(
        cloneFile,
        [
          { id: 'AUD', agent: 'reviewer', provider: 'acme', model: 'audit-a' },
          { id: 'AUD-m2', cloneOf: 'AUD', agent: 'reviewer', provider: 'zeta', model: 'audit-b', instanceLabel: 'Zeta-B' },
        ],
        { revision: stagedClone.revision },
      )
      assert.equal(approvedClone.mode, 'active')
      assert.deepEqual(approvedClone.tickets.map((x) => x.id), ['AUD', 'AUD-m2', 'SUM'])
      assert.deepEqual(approvedClone.tickets.find((x) => x.id === 'SUM').dependsOn, ['AUD', 'AUD-m2'])
      assert.equal(approvedClone.tickets.find((x) => x.id === 'AUD-m2').fanoutFrom, 'AUD')
      assert.equal(approvedClone.tickets.find((x) => x.id === 'AUD-m2').instanceLabel, 'Zeta-B')
      const lastValidated = validatedBatches.at(-1)
      assert.ok(lastValidated.some((x) => x.id === 'AUD-m2' && x.model === 'audit-b'), 'validateRoutes checked cloned ticket')

      await until(async () => (await co.status(qClone)).complete, 'approve-clone completes')
      assert.deepEqual(launched.get('approve-clone:AUD').agentOptions, { provider: 'acme', model: 'audit-a' })
      assert.deepEqual(launched.get('approve-clone:AUD-m2').agentOptions, { provider: 'zeta', model: 'audit-b' })
      const sumPrompt = launched.get('approve-clone:SUM').prompt
      assert.match(sumPrompt, /"model":"acme\/audit-a"/)
      assert.match(sumPrompt, /"model":"zeta\/audit-b"/)
      assert.match(sumPrompt, /"instanceLabel":"Zeta-B"/)

      // dag_add with explicit route must NOT be overwritten by previously approved member route
      await co.add({
        ...qClone,
        tickets: [
          {
            id: 'EXTRA',
            title: 'Extra targeted review',
            kind: 'review',
            agent: 'reviewer',
            route: { provider: 'omega', model: 'custom-add-model' },
          },
        ],
      })
      await until(
        async () => (await co.status(qClone)).tickets.find((x) => x.id === 'EXTRA')?.status === 'INTEGRATED',
        'EXTRA completes',
      )
      assert.deepEqual(launched.get('approve-clone:EXTRA').agentOptions, {
        provider: 'omega',
        model: 'custom-add-model',
      })
    } finally {
      await co.close()
    }
  },
)
