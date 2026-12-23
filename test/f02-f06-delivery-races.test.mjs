import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { mergeFastForward } from '../src/delivery.mjs'
import * as git from '../src/git.mjs'

const exec = promisify(execFile)
async function runGit(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim()
}

const review = { id: 'R', title: 'Review', prompt: 'review', kind: 'review' }
const code = { id: 'C', title: 'Code', prompt: 'code', files: ['C'] }
async function fixture(t, deliverer, onCompleteDelivery = 'manual') {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-races-'))
  const query = { cwd, parentId: 'captain', runId: 'race' }
  const manifest = {
    spec_id: 'race', finalVerification: { mode: 'skip', reason: 'unit test' },
    tickets: [{ id: 'A', title: 'First', prompt: 'write', files: ['A'] }],
  }
  const open = () => new Coordinator({
    requireApproval: false, autoCleanup: false, notify: async () => true, deliverer, onCompleteDelivery,
    launch: async ({ cwd, childId, runId, ticketId, attempt }) => ({
      childId,
      result: (async () => {
        if (ticketId === 'R') return { ok: true, detail: 'Reviewed' }
        await writeFile(join(cwd, ticketId), ticketId)
        await runGit(cwd, 'add', ticketId)
        await runGit(cwd, 'commit', '-m', ticketId, '-m',
          `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
      dispose: async () => {},
    }),
  })
  let coordinator = open()
  t.after(async () => {
    await coordinator.close()
    await rm(cwd, { recursive: true, force: true })
  })
  await runGit(cwd, 'init', '-b', 'main')
  await runGit(cwd, 'config', 'user.name', 'Test')
  await runGit(cwd, 'config', 'user.email', 'test@example.invalid')
  await runGit(cwd, 'commit', '--allow-empty', '-m', 'initial')
  await coordinator.start({ ...query, manifest })
  const [file] = coordinator.runs.keys()
  const peek = () => coordinator.peek(file)
  await t.waitFor(() => assert.equal(peek()?.complete, true), { timeout: 30000 })
  const tip = peek().verifiedSha
  return {
    cwd, tip, peek, events: () => coordinator.runs.get(file).db.events(),
    add: ticket => coordinator.add({ ...query, tickets: [ticket] }),
    deliver: action => coordinator.deliver(file, action, { tipSha: tip }),
    status: () => coordinator.status(query), replay: () => coordinator.start({ ...query, manifest }),
    async reopen() {
      await coordinator.close()
      coordinator = open()
      return coordinator.status(query)
    },
  }
}

test('in-flight PR blocks both kinds of append and releases on failure for retry', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const f = await fixture(t, { async createDraftPr(repo, args) {
    if (++calls > 1) return { ok: true, provider: 'github' }
    entered.resolve(args)
    await release.promise
    throw new Error('PR failed')
  } })
  const failed = assert.rejects(f.deliver('pr'), /PR failed/)
  try {
    assert.equal((await entered.promise).tipSha, f.tip)
    for (const ticket of [review, code]) await assert.rejects(f.add(ticket), /delivery.*progress/i)
    assert.equal(f.peek().complete, true)
  } finally {
    release.resolve()
    await failed
  }
  assert.equal(f.peek().delivery.status, 'failed')
  assert.equal((await f.deliver('pr')).delivery.status, 'pr_created')
  await f.add(code)
  assert.equal(f.peek().delivery, null)
})

test('automatic PR is scoped to the plan even when review preserves the SHA', async t => {
  const plans = []
  const f = await fixture(t, { async createDraftPr(repo, args) {
    plans.push(args.tickets.map(ticket => ticket.id))
    return { ok: true, provider: 'github' }
  } }, 'pr')
  await t.waitFor(() => assert.equal(f.peek().delivery?.status, 'pr_created'))
  await f.add(review)
  await t.waitFor(() => assert.equal(f.peek().complete, true), { timeout: 30000 })
  assert.equal(f.peek().verifiedSha, f.tip)
  await t.waitFor(() => assert.equal(f.peek().delivery?.status, 'pr_created'))
  assert.deepEqual(plans, [['A'], ['A', 'R']])
})

test('status and replay between branch deletion and receipt preserve the merge exactly once', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(t, { async mergeFastForward(repo, args) {
    const result = await mergeFastForward(repo, args)
    entered.resolve(result)
    await release.promise
    return result
  } })
  const delivery = f.deliver('merge-ff')
  try {
    assert.equal((await entered.promise).branchDeleted, true)
    const snapshots = await Promise.all([f.status(), f.replay()])
    for (const snapshot of snapshots) {
      assert.equal(snapshot.halted, false)
      assert.equal(snapshot.deliveryPending, true)
    }
    await assert.rejects(f.add(code), /delivery.*progress/i)
  } finally {
    release.resolve()
    await delivery
  }
  assert.equal((await f.status()).delivery.status, 'merged')
  await f.deliver('merge-ff')
  assert.equal(f.events().filter(e => e.type === 'delivery_merged').length, 1)
  await assert.rejects(f.add(review), /already been merged/)
  await runGit(f.cwd, 'branch', 'integration/race', 'HEAD^')
  assert.equal((await f.status()).halted, true)
})

test('a PR request after fast-forward preserves the merge and blocks append across reopen', async t => {
  let calls = 0
  const f = await fixture(t, { mergeFastForward, async createDraftPr() {
    calls++
    throw new Error('unexpected PR after merge')
  } })
  const { delivery } = await f.deliver('merge-ff')
  assert.equal(delivery.status, 'merged')
  assert.equal(delivery.branchDeleted, true)
  for (const read of [f.status, f.reopen]) {
    const snapshot = await read()
    assert.equal(snapshot.halted, false)
    assert.deepEqual(snapshot.delivery, delivery)
    assert.deepEqual((await f.deliver('pr')).delivery, delivery)
    assert.equal(calls, 0)
    for (const ticket of [review, code]) await assert.rejects(f.add(ticket), /already been merged/)
    assert.deepEqual((await f.deliver('merge-ff')).delivery, delivery)
    assert.equal(f.events().filter(e => e.type === 'delivery_merged').length, 1)
  }
})

test('a pending fast-forward does not excuse deletion before the target advances', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(t, { async mergeFastForward() {
    entered.resolve()
    await release.promise
    return { ok: false, reason: 'blocked' }
  } })
  const failed = assert.rejects(f.deliver('merge-ff'), /blocked/)
  try {
    await entered.promise
    await runGit(f.cwd, 'branch', '-D', 'integration/race')
    assert.equal((await f.status()).halted, true)
  } finally {
    release.resolve()
    await failed
  }
  assert.equal((await f.status()).halted, true)
})

test('push uses the verified SHA even if the local branch moves after validation', async t => {
  const f = await fixture(t, {})
  const ref = 'refs/heads/integration/race'
  await runGit(f.cwd, 'init', '--bare', 'remote.git')
  await runGit(f.cwd, 'remote', 'add', 'origin', join(f.cwd, 'remote.git'))
  await runGit(f.cwd, 'update-ref', ref, 'main', f.tip)
  await git.pushBranch(await git.repoInfo(f.cwd), { ref, expectedSha: f.tip })
  assert.equal(await runGit(join(f.cwd, 'remote.git'), 'rev-parse', ref), f.tip)
})
