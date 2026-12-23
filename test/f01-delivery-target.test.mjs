import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { createDraftPr, mergeFastForward } from '../src/delivery.mjs'
import * as git from '../src/git.mjs'

const exec = promisify(execFile)
async function runGit(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim()
}

async function fixture(t, kind = 'HEAD', onCompleteDelivery = 'manual') {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-f01-'))
  const cwd = join(dir, 'repo')
  let coordinator
  t.after(async () => {
    await coordinator?.close()
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(cwd)
  await runGit(cwd, 'init', '-b', 'main')
  await runGit(cwd, 'config', 'user.name', 'Test')
  await runGit(cwd, 'config', 'user.email', 'test@example.invalid')
  await runGit(cwd, 'commit', '--allow-empty', '-m', 'initial')
  await runGit(cwd, 'branch', 'release')
  const sha = await runGit(cwd, 'rev-parse', 'HEAD')
  if (kind === 'detached') await runGit(cwd, 'switch', '--detach', sha)
  const query = { cwd, parentId: 'captain', runId: 'target' }
  const manifest = {
    spec_id: 'target', base_ref: kind === 'sha' ? sha : kind === 'detached' ? 'HEAD' : kind,
    finalVerification: { mode: 'skip', reason: 'unit test' },
    tickets: [{ id: 'T', title: 'Write file', prompt: 'write', files: ['feature'] }],
  }
  const calls = []
  const open = () => new Coordinator({
    requireApproval: false, autoCleanup: false, onCompleteDelivery, notify: async () => true,
    deliverer: {
      mergeFastForward,
      createDraftPr: async (repo, args) => {
        const target = await git.resolveBaseBranchRef(repo, args.baseRef)
        calls.push(target)
        return { ok: true, provider: 'github', targetBranch: target?.slice('refs/heads/'.length) }
      },
    },
    launch: async ({ cwd, childId, runId, ticketId, attempt }) => ({
      childId,
      result: (async () => {
        await writeFile(join(cwd, 'feature'), 'feature\n')
        await runGit(cwd, 'add', 'feature')
        await runGit(cwd, 'commit', '-m', 'feature', '-m',
          `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
      dispose: async () => {},
    }),
  })
  coordinator = open()
  await coordinator.start({ ...query, manifest })
  const [file] = coordinator.runs.keys()
  await t.waitFor(() => assert.equal(coordinator.peek(file)?.complete, true), { timeout: 30000 })
  const tip = coordinator.peek(file).verifiedSha
  return {
    cwd, sha, calls, tip,
    status: () => coordinator.peek(file),
    deliver: action => coordinator.deliver(file, action, { tipSha: tip }),
    cleanup: () => coordinator.cleanup(query),
    replay: () => coordinator.start({ ...query, manifest }),
    async reopen(legacy = false) {
      await coordinator.close()
      if (legacy) {
        const db = new DatabaseSync(file)
        db.exec(`UPDATE run SET repo=json_remove(repo, '$.baseBranchRef')`)
        db.close()
      }
      coordinator = open()
      return coordinator.status(query)
    },
  }
}

test('HEAD freezes the branch for replay, PR and fast-forward across checkout and restart', async t => {
  const f = await fixture(t)
  await runGit(f.cwd, 'switch', 'release')
  await f.reopen()
  await f.replay()
  await f.deliver('pr')
  assert.deepEqual(f.calls, ['refs/heads/main'])
  await f.deliver('merge-ff')
  assert.equal(await runGit(f.cwd, 'rev-parse', 'main'), f.tip)
  assert.equal(await runGit(f.cwd, 'rev-parse', 'release'), f.sha)
})

for (const legacy of [false, true]) {
  test(`switch after merge preserves trust and cleanup with ${legacy ? 'legacy receipt' : 'frozen target'}`, async t => {
    const f = await fixture(t)
    assert.equal((await f.deliver('merge-ff')).delivery.branchDeleted, true)
    await runGit(f.cwd, 'switch', 'release')
    const status = await f.reopen(legacy)
    assert.equal(status.halted, false)
    assert.equal(status.complete, true)
    assert.equal((await f.cleanup()).results[0].status, 'cleaned')
  })
}

test('automatic fast-forward without a branch records failure without PR fallback', async t => {
  const f = await fixture(t, 'sha', 'merge-ff')
  await t.waitFor(() => assert.equal(f.status().delivery?.status, 'failed'), { timeout: 30000 })
  assert.equal(f.status().halted, false)
  assert.deepEqual(f.calls, [])
  assert.equal(await runGit(f.cwd, 'rev-parse', 'main'), f.sha)
})

for (const kind of ['detached', 'sha', 'legacy']) {
  test(`${kind} allows manual work but never infers a delivery branch`, async t => {
    const f = await fixture(t, kind === 'legacy' ? 'HEAD' : kind)
    await runGit(f.cwd, 'switch', 'release')
    assert.equal((await f.reopen(kind === 'legacy')).complete, true)
    for (const action of ['pr', 'merge-ff']) await assert.rejects(f.deliver(action), /本地分支/)
    assert.deepEqual(f.calls, [])
    assert.equal(await runGit(f.cwd, 'rev-parse', 'release'), f.sha)
    assert.equal(await runGit(f.cwd, 'rev-parse', 'integration/target'), f.tip)
  })
}

test('legacy explicit branch remains deliverable and literal SHA cannot fall back to a remote default', async t => {
  const f = await fixture(t, 'release')
  await f.reopen(true)
  const remote = join(f.cwd, '..', 'bare')
  await runGit(f.cwd, 'init', '--bare', '-b', 'main', remote)
  await runGit(f.cwd, 'remote', 'add', 'origin', remote)
  const result = await createDraftPr(await git.repoInfo(f.cwd), {
    targetRef: 'refs/heads/integration/target', tipSha: f.tip, baseRef: f.sha, prProvider: 'gitlab',
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /本地分支/)
  assert.equal(await runGit(remote, 'branch', '--list'), '')
  await f.deliver('merge-ff')
  assert.equal(await runGit(f.cwd, 'rev-parse', 'release'), f.tip)
  assert.equal(await runGit(f.cwd, 'rev-parse', 'main'), f.sha)
})
