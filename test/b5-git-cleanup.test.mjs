import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, rm, access, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  repoInfo,
  resolveRef,
  initIntegration,
  prepareWorktree,
  buildCandidate,
  switchCandidate,
  publishCandidate,
  releaseCandidate,
  sweepCheckouts,
  sweepCandidatePins,
  unpinCandidate,
  buildTrain,
} from '../src/git.mjs'

const exec = promisify(execFile)
const target = 'refs/heads/integration/b5-cleanup'
const pinPrefix = 'refs/dsh-agent-teams/candidates/'

async function g(cwd, ...args) {
  const { stdout } = await exec('git', args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })
  return stdout.trim()
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-b5-git-cleanup-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const main = join(root, 'main')
  await mkdir(main)
  await g(main, 'init', '-q', '-b', 'main')
  await g(main, 'config', 'user.name', 'DAG test')
  await g(main, 'config', 'user.email', 'test@example.invalid')
  await g(main, 'config', 'commit.gpgSign', 'false')
  await writeFile(join(main, 'common.txt'), 'before\n')
  await g(main, 'add', 'common.txt')
  await g(main, 'commit', '-qm', 'Seed')
  const repo = await repoInfo(main)
  const base = await resolveRef(repo, 'main')
  return { root, main, repo, base }
}

async function finish(wt, file, content, msg) {
  await writeFile(join(wt, file), content)
  await g(wt, 'add', file)
  await g(wt, 'commit', '-qm', msg)
  return resolveRef(wt, 'HEAD')
}

async function ignoreInCommon(main, pattern) {
  const common = await g(main, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  await mkdir(join(common, 'info'), { recursive: true })
  await writeFile(join(common, 'info', 'exclude'), pattern)
}

const listPins = async (main, prefix = pinPrefix) => {
  const out = await g(main, 'for-each-ref', '--format=%(refname)', prefix)
  return out ? out.split('\n').sort() : []
}

async function writeHook(main, name, script) {
  const common = await g(main, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const hooks = join(common, 'hooks')
  await mkdir(hooks, { recursive: true })
  const file = join(hooks, name)
  await writeFile(file, script)
  await chmod(file, 0o755)
  return file
}

test('clean unpublished candidate checkout is not swept away by its own pin, and dirty .env stays', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  await ignoreInCommon(main, '*.env\n')
  const a = join(root, 'a')
  const b = join(root, 'b')
  await prepareWorktree(repo, a, 'ticket/b5-cleanup/A', base)
  await prepareWorktree(repo, b, 'ticket/b5-cleanup/B', base)
  const aTip = await finish(a, 'a.txt', 'A\n', 'Finish A')
  const bTip = await finish(b, 'b.txt', 'B\n', 'Finish B')

  const run = join(root, 'run')
  const candA = join(run, 'candidates', 'cand-a')
  const candB = join(run, 'candidates', 'cand-b')
  const shaA = await buildCandidate(repo, candA, base, aTip)
  const shaB = await buildCandidate(repo, candB, shaA, bTip)
  // Switch cleanly back to shaA so shaB is no longer a worktree HEAD while shaA is.
  await switchCandidate(repo, candB, shaB, shaA)
  // Keep a dirty credential file in candA.
  await writeFile(join(candA, 'local.env'), 'SECRET=1\n')

  const swept = await sweepCheckouts(repo, run)
  const byPath = Object.fromEntries(swept.map((r) => [r.path, r]))
  assert.equal(byPath[candA].status, 'skipped')
  assert.match(byPath[candA].reason, /not reachable from any ref outside refs\/dsh-agent-teams\/candidates\//)
  assert.equal(byPath[candB].status, 'skipped')
  assert.match(byPath[candB].reason, /not reachable from any ref outside refs\/dsh-agent-teams\/candidates\//)

  // Neither pin is dropped: shaA is still checked out and shaB is unreachable elsewhere.
  const pinResults = await sweepCandidatePins(repo)
  assert.deepEqual(pinResults.filter((r) => r.status === 'removed'), [])
  assert.deepEqual(await listPins(main), [pinPrefix + shaA, pinPrefix + shaB].sort())
  assert.equal(await readFile(join(candA, 'local.env'), 'utf8'), 'SECRET=1\n')

  // Publish shaA and restore its pin to simulate a failed housekeeping delete.
  await publishCandidate(repo, target, base, shaA)
  await g(main, 'update-ref', pinPrefix + shaA, shaA)

  // Now clean candB is removed because shaA is reachable from integration/b5-cleanup,
  // while dirty candA (holding local.env) still stays and blocks pin(shaA) via heads.has(shaA).
  const afterPublish = await sweepCheckouts(repo, run)
  const byAfter = Object.fromEntries(afterPublish.map((r) => [r.path, r]))
  assert.equal(byAfter[candB].status, 'removed')
  assert.equal(byAfter[candA].status, 'skipped')
  assert.match(byAfter[candA].reason, /ignored: "local\.env"/)
  assert.equal(await readFile(join(candA, 'local.env'), 'utf8'), 'SECRET=1\n')
  assert.deepEqual(await listPins(main), [pinPrefix + shaA, pinPrefix + shaB].sort())

  // Once local.env is removed, candA is swept and only pin(shaA) is dropped; pin(shaB) stays.
  await rm(join(candA, 'local.env'))
  const finalCheckouts = await sweepCheckouts(repo, run)
  assert.equal(finalCheckouts.find((r) => r.path === candA).status, 'removed')
  const finalPins = await sweepCandidatePins(repo)
  assert.deepEqual(
    finalPins.map((r) => [r.path, r.status]),
    [
      [pinPrefix + shaA, 'removed'],
      [pinPrefix + shaB, 'skipped'],
    ].sort((x, y) => (x[0] < y[0] ? -1 : 1)),
  )
  assert.deepEqual(await listPins(main), [pinPrefix + shaB])
  assert.equal(await g(main, 'cat-file', '-t', shaB), 'commit')
})

test('sweepCandidatePins prefix option scopes sweeps inside the candidate pin namespace', async (t) => {
  const { main, repo, base } = await fixture(t)
  // Advance main so `base` is reachable from refs/heads/main without being checked out as a worktree HEAD.
  await finish(main, 'next.txt', 'next\n', 'Advance main')
  const runAPrefix = pinPrefix + 'run-a/'
  const runBPrefix = pinPrefix + 'run-b/'
  await g(main, 'update-ref', runAPrefix + base, base)
  await g(main, 'update-ref', runBPrefix + base, base)

  const res = await sweepCandidatePins(repo, { prefix: runAPrefix })
  assert.deepEqual(res, [{ kind: 'pin', path: runAPrefix + base, status: 'removed' }])
  assert.deepEqual(await listPins(main), [runBPrefix + base])

  await assert.rejects(sweepCandidatePins(repo, { prefix: 'refs/heads/' }), /must be inside/)
  await assert.rejects(sweepCandidatePins(repo, { prefix: pinPrefix + '../heads/' }), /check-ref-format/)
})

test('buildTrain keeps pins until checkout release on non-conflict failure and supports opt-in unpinOnFailure', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const a = join(root, 'a')
  await prepareWorktree(repo, a, 'ticket/b5-cleanup/A', base)
  const aTip = await finish(a, 'a.txt', 'A\n', 'Finish A')

  // Default behavior: isAncestor failure preserves pins until caller releases checkout.
  const train1 = join(root, 'candidates', 'train-ancestor')
  const err1 = await buildTrain(repo, train1, base, [aTip, base]).then(
    () => null,
    (err) => err,
  )
  assert.match(err1.message, /already belongs/)
  assert.equal(err1.sourceSha, base)
  assert.equal(err1.headSha, await resolveRef(train1, 'HEAD'))
  assert.deepEqual(err1.merges, [{ sourceSha: aTip, sha: err1.headSha }])
  assert.deepEqual(err1.unpinFailures, [])
  assert.deepEqual(await listPins(main), [pinPrefix + err1.headSha])

  // Release first, then unpin.
  await releaseCandidate(repo, train1, err1.headSha)
  await assert.rejects(access(train1))
  assert.deepEqual(await listPins(main), [pinPrefix + err1.headSha])
  for (const m of err1.merges) await unpinCandidate(repo, m.sha)
  assert.deepEqual(await listPins(main), [])

  // Opt-in eager unpinning preserves previous option contract when explicitly requested.
  const train2 = join(root, 'candidates', 'train-eager')
  const err2 = await buildTrain(repo, train2, base, [aTip, base], { unpinOnFailure: true }).then(
    () => null,
    (err) => err,
  )
  assert.equal(err2.sourceSha, base)
  assert.equal(err2.headSha, await resolveRef(train2, 'HEAD'))
  assert.deepEqual(err2.unpinFailures, [])
  assert.deepEqual(await listPins(main), [])
  await releaseCandidate(repo, train2, err2.headSha)
})

test('buildTrain preserves pins and attaches metadata on non-conflict merge and assertCandidate failures', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const a = join(root, 'a')
  const b = join(root, 'b')
  await prepareWorktree(repo, a, 'ticket/b5-cleanup/A', base)
  await prepareWorktree(repo, b, 'ticket/b5-cleanup/B', base)
  const aTip = await finish(a, 'a.txt', 'A\n', 'Finish A')
  const bTip = await finish(b, 'b.txt', 'B\n', 'Finish B')

  // 1) Non-conflict merge failure on the second source via pre-merge-commit hook.
  const preHook = await writeHook(
    main,
    'pre-merge-commit',
    '#!/bin/sh\nif [ -f b.txt ]; then\n  echo "hook rejected" >&2\n  exit 1\nfi\nexit 0\n',
  )
  const trainMergeFail = join(root, 'candidates', 'train-merge-fail')
  const mergeErr = await buildTrain(repo, trainMergeFail, base, [aTip, bTip]).then(
    () => null,
    (err) => err,
  )
  assert.match(mergeErr.message, /Merge train failed to merge/)
  assert.equal(mergeErr.sourceSha, bTip)
  assert.equal(mergeErr.headSha, await resolveRef(trainMergeFail, 'HEAD'))
  assert.deepEqual(mergeErr.merges, [{ sourceSha: aTip, sha: mergeErr.headSha }])
  assert.deepEqual(mergeErr.unpinFailures, [])
  // Pin must survive because the checkout is preserved (and still has the aborted/failed merge state).
  assert.deepEqual(await listPins(main), [pinPrefix + mergeErr.headSha])
  await rm(preHook)

  // Clean up merge-failed checkout before testing assertCandidate failure.
  await g(trainMergeFail, 'merge', '--abort')
  await releaseCandidate(repo, trainMergeFail, mergeErr.headSha)
  for (const m of mergeErr.merges) await unpinCandidate(repo, m.sha)
  assert.deepEqual(await listPins(main), [])

  // 2) assertCandidate failure after merge completes via post-merge hook dirtying the checkout.
  const postHook = await writeHook(
    main,
    'post-merge',
    '#!/bin/sh\necho "dirty" > leaked.txt\n',
  )
  const trainAssertFail = join(root, 'candidates', 'train-assert-fail')
  const assertErr = await buildTrain(repo, trainAssertFail, base, [aTip]).then(
    () => null,
    (err) => err,
  )
  assert.match(assertErr.message, /Candidate checkout changed, is on a branch, or has pending work/)
  assert.equal(assertErr.headSha, await resolveRef(trainAssertFail, 'HEAD'))
  assert.deepEqual(assertErr.merges, [{ sourceSha: aTip, sha: assertErr.headSha }])
  assert.deepEqual(assertErr.unpinFailures, [])
  // Dirty checkout and its pin both stay intact.
  await assert.rejects(releaseCandidate(repo, trainAssertFail, assertErr.headSha), /Candidate checkout changed/)
  assert.deepEqual(await listPins(main), [pinPrefix + assertErr.headSha])
  assert.equal(await readFile(join(trainAssertFail, 'leaked.txt'), 'utf8'), 'dirty\n')
  await rm(postHook)
})
