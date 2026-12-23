import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, access, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  repoInfo,
  resolveRef,
  initIntegration,
  localRefExists,
  prepareWorktree,
  setWorktreeAddHook,
  inspectWorktree,
  isAncestor,
  verifySource,
  buildCandidate,
  assertCandidate,
  assertCheckedTree,
  assertMergeParents,
  readCommitMessage,
  publishCandidate,
  releaseCandidate,
  addProbe,
  releaseProbe,
  sweepCheckouts,
  sweepCandidatePins,
  unpinCandidate,
  buildTrain,
  cleanupWorktree,
  isRegenerable,
  runChecks,
} from '../src/git.mjs'

const exec = promisify(execFile)
const target = 'refs/heads/integration/test-run'
async function g(cwd, ...args) {
  const { stdout } = await exec('git', args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })
  return stdout.trim()
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ticket-git-'))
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
async function finish(cwd, file, data, message) {
  await writeFile(join(cwd, file), data)
  await g(cwd, 'add', '--', file)
  await g(cwd, 'commit', '-qm', message)
  return resolveRef(cwd, 'HEAD')
}

test('integration ownership is local only and initial reference creation is an atomic claim', async (t) => {
  const { repo, base, main } = await fixture(t)
  assert.equal(await localRefExists(repo, target), false)
  await assert.rejects(localRefExists('/this/checkout/does/not/exist', target))
  await assert.rejects(localRefExists(repo, 'refs/remotes/origin/a'))
  assert.equal(await initIntegration(repo, target, 'refs/heads/main'), base)
  assert.equal(await localRefExists(repo, target), true)
  await assert.rejects(initIntegration(repo, target, base))
  for (const ref of [
    'refs/heads/main',
    'refs/remotes/origin/a',
    'refs/heads/integration/../evil',
    'refs/heads/integration/t/a',
    '--help',
    'refs/heads/integration/run.lock',
  ]) {
    await assert.rejects(initIntegration(repo, ref, base))
  }
  await g(main, 'update-ref', 'refs/remotes/origin/main', base)
  await g(main, 'tag', 'version-one', base)
  for (const name of [
    '--all',
    'refs/remotes/origin/main',
    'origin/main',
    'refs/tags/version-one',
    'main^{commit}',
  ]) {
    await assert.rejects(resolveRef(repo, name))
  }
  assert.equal(await resolveRef(repo, 'HEAD'), base)
  assert.equal(await resolveRef(repo, base), base)
})

test('first dispatch is idempotent; a resume may keep dirty files but never the wrong ticket/repository or base', async (t) => {
  const { root, repo, base, main } = await fixture(t)
  const other = await fixture(t)
  const mismatched = { root: repo.root, commonDir: other.repo.commonDir }
  await assert.rejects(initIntegration(mismatched, target, base), /identity changed/)
  assert.equal(await localRefExists(repo, target), false)
  const slot = join(root, 'task-A'),
    branch = 'ticket/test-run/A'
  assert.deepEqual(await prepareWorktree(repo, slot, branch, base), { head: base, clean: true })
  assert.deepEqual(await prepareWorktree(repo, slot, branch, base), { head: base, clean: true })
  await assert.rejects(verifySource(repo, slot, branch, base))
  await assert.rejects(inspectWorktree(repo, slot, 'ticket/test-run/B', base))
  await assert.rejects(inspectWorktree(other.repo, slot, branch, base))
  await assert.rejects(prepareWorktree(repo, slot, '../bad', base))
  const side = await finish(main, 'other.txt', 'other\n', 'Advance main independently')
  await assert.rejects(inspectWorktree(repo, slot, branch, side, { resume: true }))
  assert.equal(await isAncestor(repo, side, base), false)
  await assert.rejects(isAncestor(repo, '1'.repeat(40), base))
  await writeFile(join(slot, 'A.txt'), 'partial\n')
  await assert.rejects(prepareWorktree(repo, slot, branch, base))
  assert.equal((await prepareWorktree(repo, slot, branch, base, { resume: true })).clean, false)
  assert.equal(await readFile(join(slot, 'A.txt'), 'utf8'), 'partial\n')
  const committed = await finish(slot, 'A.txt', 'complete\n', 'DAG-Complete: yes')
  assert.equal(await verifySource(repo, slot, branch, base), committed)
  assert.match(await readCommitMessage(repo, committed), /DAG-Complete: yes/)
  await assert.rejects(prepareWorktree(repo, slot, branch, base))
  await g(main, 'worktree', 'remove', slot)
  assert.equal((await prepareWorktree(repo, slot, branch, base, { resume: true })).head, committed)
  await mkdir(join(slot, 'nested'))
  await assert.rejects(inspectWorktree(repo, join(slot, 'nested'), branch, base, { resume: true }))
})


test('concurrent prepareWorktree calls on one repository are serialized and all succeed', async (t) => {
  const { root, repo, base } = await fixture(t)
  t.after(() => setWorktreeAddHook(null))
  let inflight = 0,
    peak = 0,
    adds = 0
  setWorktreeAddHook(async () => {
    inflight++
    peak = Math.max(peak, inflight)
    adds++
    await new Promise((r) => setTimeout(r, 15))
    inflight--
  })
  const owned = join(root, 'tickets')
  const ids = Array.from({ length: 16 }, (_, i) => 'T' + i)
  await Promise.all(ids.map((id) => prepareWorktree(repo, join(owned, id), 'ticket/test-run/' + id, base)))
  assert.equal(adds, 16)
  assert.equal(peak, 1, 'git worktree add must not overlap in one repository')
  for (const id of ids)
    assert.deepEqual(await inspectWorktree(repo, join(owned, id), 'ticket/test-run/' + id, base), { head: base, clean: true })
})

test('a commondir race during worktree add is retried; other errors are not', async (t) => {
  const { root, repo, base } = await fixture(t)
  t.after(() => setWorktreeAddHook(null))
  const commondir = (wording) => {
    const err = new Error('Command failed: git worktree add: fatal: failed to read .git/worktrees/other/commondir: ' + wording)
    err.stderr = 'fatal: failed to read .git/worktrees/other/commondir: ' + wording + '\n'
    err.code = 128
    return err
  }
  let attempts = 0
  setWorktreeAddHook(async () => {
    attempts++
    if (attempts < 3) throw commondir('No error')
  })
  await prepareWorktree(repo, join(root, 'ok'), 'ticket/test-run/Ok', base)
  assert.equal(attempts, 3)
  assert.deepEqual(await inspectWorktree(repo, join(root, 'ok'), 'ticket/test-run/Ok', base), { head: base, clean: true })

  attempts = 0
  setWorktreeAddHook(async () => {
    attempts++
    const err = new Error('Command failed: git worktree add: fatal: not a git repository')
    err.stderr = 'fatal: not a git repository\n'
    err.code = 128
    throw err
  })
  await assert.rejects(prepareWorktree(repo, join(root, 'bad'), 'ticket/test-run/Bad', base), /not a git repository/)
  assert.equal(attempts, 1)
  await assert.rejects(access(join(root, 'bad')))

  attempts = 0
  setWorktreeAddHook(async () => {
    attempts++
    throw commondir('Undefined error: 0')
  })
  await assert.rejects(prepareWorktree(repo, join(root, 'giveup'), 'ticket/test-run/Giveup', base), /commondir/)
  assert.equal(attempts, 4)
  await assert.rejects(access(join(root, 'giveup')))
})

// chmod cannot make a file unreadable on Windows, so the commondir race this
// test stages never happens there.
test('prepareWorktree attaches a branch left behind by a failed add -b after a commondir race', { skip: process.platform === 'win32' && 'chmod 000 does not block reads on Windows' }, async (t) => {
  const { root, main, repo, base } = await fixture(t)
  const commondir = join(main, '.git', 'worktrees', 'bogus', 'commondir')
  t.after(async () => {
    setWorktreeAddHook(null)
    await chmod(commondir, 0o644).catch(() => {})
  })
  // Same shape as git 2.47: add -b creates the branch, then fails reading a
  // sibling worktree's commondir, and leaves no worktree. The next try must
  // attach the existing branch without -b.
  const bogus = join(main, '.git', 'worktrees', 'bogus')
  await mkdir(bogus, { recursive: true })
  await mkdir(join(root, 'bogus'))
  await writeFile(join(root, 'bogus', '.git'), 'gitdir: ' + bogus + '\n')
  await writeFile(join(bogus, 'gitdir'), join(root, 'bogus', '.git') + '\n')
  await writeFile(join(bogus, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(commondir, '../..\n')
  const calls = []
  setWorktreeAddHook(async ({ attempt, args }) => {
    calls.push({ attempt, create: args.includes('-b') })
    await chmod(commondir, attempt === 0 ? 0o000 : 0o644)
  })
  const wt = join(root, 'task-A')
  const branch = 'ticket/test-run/A'
  await prepareWorktree(repo, wt, branch, base)
  assert.deepEqual(await inspectWorktree(repo, wt, branch, base), { head: base, clean: true })
  assert.equal(await localRefExists(repo, 'refs/heads/' + branch), true)
  assert.equal(calls[0].create, true, 'first add used -b')
  assert.ok(
    calls.slice(1).some((c) => c.create === false),
    'retry attached the existing branch without -b: ' + JSON.stringify(calls),
  )
})

test('a leftover worktree that holds only a .git file is cleared so the same path can be added', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  t.after(() => setWorktreeAddHook(null))
  const wt = join(root, 'task-A')
  const branch = 'ticket/test-run/A'
  const commondir = () => {
    const err = new Error('Command failed: git worktree add: fatal: failed to read .git/worktrees/other/commondir: No error')
    err.stderr = 'fatal: failed to read .git/worktrees/other/commondir: No error\n'
    err.code = 128
    return err
  }
  let planted = false
  setWorktreeAddHook(async ({ path }) => {
    if (planted) return
    planted = true
    // A mid-add leftover: the admin dir is still registered, the checkout holds
    // only .git, and commondir is gone so the plugin will not treat it as live.
    await g(main, 'worktree', 'add', '-b', branch, '--', path, base)
    const admin = (await readFile(join(path, '.git'), 'utf8')).replace(/^gitdir:\s*/i, '').trim()
    for (const name of await readdir(path)) if (name !== '.git') await rm(join(path, name), { recursive: true, force: true })
    await rm(join(admin, 'commondir'))
    throw commondir()
  })
  try {
    await prepareWorktree(repo, wt, branch, base)
  } catch (error) {
    const files = await readdir(wt).catch((err) => [err.code])
    const worktrees = await g(main, 'worktree', 'list', '--porcelain').catch((err) => err.message)
    t.diagnostic(JSON.stringify({ files, worktrees }))
    throw error
  }
  assert.deepEqual(await inspectWorktree(repo, wt, branch, base), { head: base, clean: true })
})

test('commondir cleanup preserves a lone gitfile pointing outside this repository', async (t) => {
  const { root, repo, base } = await fixture(t)
  const other = await fixture(t)
  const wt = join(root, 'task-A')
  const gitfile = join(wt, '.git')
  const branch = 'ticket/test-run/A'
  const contents = 'gitdir: ' + join(other.main, '.git', 'worktrees', 'unknown') + '\n'
  t.after(() => setWorktreeAddHook(null))
  let planted = false
  setWorktreeAddHook(async () => {
    if (planted) return
    planted = true
    await mkdir(wt)
    await writeFile(gitfile, contents)
    const error = new Error('fatal: failed to read .git/worktrees/other/commondir: No error')
    error.stderr = error.message
    throw error
  })
  await assert.rejects(prepareWorktree(repo, wt, branch, base), /commondir/)
  assert.equal(await readFile(gitfile, 'utf8'), contents)
})

test('a ticket worktree deleted by hand is pruned and reattached on resume', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  const wt = join(root, 'task-A')
  const branch = 'ticket/test-run/A'
  await prepareWorktree(repo, wt, branch, base)
  const tip = await finish(wt, 'A.txt', 'done\n', 'Work')
  await rm(wt, { recursive: true, force: true })
  const stale = await g(main, 'worktree', 'list', '--porcelain')
  assert.match(stale, /prunable/)
  assert.match(stale, /branch refs\/heads\/ticket\/test-run\/A/)
  const state = await prepareWorktree(repo, wt, branch, base, { resume: true })
  assert.deepEqual(state, { head: tip, clean: true })
  assert.deepEqual(await inspectWorktree(repo, wt, branch, base, { resume: true }), { head: tip, clean: true })
  assert.equal(await g(wt, 'symbolic-ref', 'HEAD'), 'refs/heads/' + branch)
  assert.equal(await g(wt, 'rev-parse', 'HEAD'), tip)
})

test('a checkout replaced by another clone after a passed identity check is still rejected', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  // Pass (and remember) the identity check first.
  assert.equal(await resolveRef(repo, 'HEAD'), base)
  assert.equal(await resolveRef(repo, 'HEAD'), base)
  await rename(main, join(root, 'original'))
  await g(root, 'clone', '-q', '--separate-git-dir', join(root, 'elsewhere.git'), join(root, 'original'), main)
  // Same checkout path and SHAs, but a different Git administration directory.
  assert.equal(await g(main, 'rev-parse', 'HEAD'), base)
  await assert.rejects(resolveRef(repo, 'HEAD'), /identity changed/)
  await assert.rejects(resolveRef(repo, 'HEAD'), /identity changed/)
})

test('trial merges use exact parents, cannot publish a stale tip or checked-out integration, clean up only owned checkouts', async (t) => {
  const { root, repo, base, main } = await fixture(t)
  await initIntegration(repo, target, base)
  const a = join(root, 'a'),
    b = join(root, 'b'),
    trialA = join(root, 'candidate-a'),
    trialB = join(root, 'candidate-b')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  await prepareWorktree(repo, b, 'ticket/test-run/B', base)
  const aTip = await finish(a, 'A.txt', 'A', 'Finish A')
  const bTip = await finish(b, 'B.txt', 'B', 'Finish B')
  const candA = await buildCandidate(repo, trialA, base, aTip)
  const candB = await buildCandidate(repo, trialB, base, bTip)
  assert.equal(await assertCandidate(repo, trialA, candA), candA)
  await assertMergeParents(repo, candA, base, aTip)
  await assert.rejects(assertMergeParents(repo, candA, base, bTip))
  const held = join(root, 'user-owns-integration')
  await g(main, 'worktree', 'add', held, 'integration/test-run')
  await assert.rejects(publishCandidate(repo, target, base, candA), /checked out/)
  await g(main, 'worktree', 'remove', held)
  await publishCandidate(repo, target, base, candA)
  await assert.rejects(publishCandidate(repo, target, base, candB))
  assert.equal(await resolveRef(repo, target), candA)
  const fresh = await buildCandidate(repo, trialB, candA, bTip)
  assert.notEqual(candB, fresh)
  await publishCandidate(repo, target, candA, fresh)
  assert.equal(await isAncestor(repo, candA, fresh), true)
  await writeFile(join(trialA, 'untracked'), 'keep')
  await assert.rejects(releaseCandidate(repo, trialA, candA))
  assert.equal(await readFile(join(trialA, 'untracked'), 'utf8'), 'keep')
  await rm(join(trialA, 'untracked'))
  await releaseCandidate(repo, trialA, candA)
  await assert.rejects(access(trialA))
  const unowned = join(root, 'user-detached')
  await g(main, 'worktree', 'add', '--detach', unowned, fresh)
  await assert.rejects(releaseCandidate(repo, unowned, fresh), /not a candidate owned/)
  await access(unowned)
  await releaseCandidate(repo, trialB, fresh)
})

async function ignoreInCommon(main, patterns) {
  await writeFile(join(main, '.git', 'info', 'exclude'), patterns)
}

test('release removes a probe and a candidate that hold only ignored regenerable output', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  await ignoreInCommon(main, 'node_modules/\n__pycache__/\nbuild/\n')
  const a = join(root, 'a')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  const aTip = await finish(a, 'A.txt', 'A', 'Finish A')

  const trial = join(root, 'candidates', 'candidate-a')
  const candidate = await buildCandidate(repo, trial, base, aTip)
  await mkdir(join(trial, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(trial, 'node_modules', 'pkg', 'index.js'), 'x')
  await mkdir(join(trial, 'build'), { recursive: true })
  await writeFile(join(trial, 'build', 'out.js'), 'x')
  await releaseCandidate(repo, trial, candidate)
  await assert.rejects(access(trial))

  const probe = join(root, 'probes', 'probe-a')
  await addProbe(repo, probe, base)
  await mkdir(join(probe, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(probe, 'node_modules', 'pkg', 'index.js'), 'x')
  await mkdir(join(probe, 'src', '__pycache__'), { recursive: true })
  await writeFile(join(probe, 'src', '__pycache__', 'm.pyc'), 'x')
  await releaseProbe(repo, probe, base)
  await assert.rejects(access(probe))
  assert.equal(await g(main, 'worktree', 'list', '--porcelain').then((out) => out.includes('probe-a')), false)
})

test('release keeps a probe and a candidate that hold a credential, and names the file', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  await ignoreInCommon(main, 'node_modules/\n*.env\nbuild/\n')
  const a = join(root, 'a')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  const aTip = await finish(a, 'A.txt', 'A', 'Finish A')

  const trial = join(root, 'candidates', 'candidate-a')
  const candidate = await buildCandidate(repo, trial, base, aTip)
  await mkdir(join(trial, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(trial, 'node_modules', 'pkg', 'index.js'), 'x')
  await writeFile(join(trial, 'local.env'), 'secret')
  await assert.rejects(releaseCandidate(repo, trial, candidate), /Candidate retained.*ignored: "local\.env"/s)
  assert.equal(await readFile(join(trial, 'local.env'), 'utf8'), 'secret')

  const probe = join(root, 'probes', 'probe-a')
  await addProbe(repo, probe, base)
  await mkdir(join(probe, 'build'), { recursive: true })
  await writeFile(join(probe, 'build', 'out.js'), 'x')
  await writeFile(join(probe, 'build', '.env'), 'secret')
  await assert.rejects(releaseProbe(repo, probe, base), /Probe retained.*ignored: "build\/\.env"/s)
  assert.equal(await readFile(join(probe, 'build', '.env'), 'utf8'), 'secret')

  // Once the credential is gone, the same call succeeds and the regenerable output goes with it.
  await rm(join(trial, 'local.env'))
  await releaseCandidate(repo, trial, candidate)
  await rm(join(probe, 'build', '.env'))
  await releaseProbe(repo, probe, base)
  await assert.rejects(access(trial))
  await assert.rejects(access(probe))
})

test('sweep removes leftover probes and candidates, and keeps anything with local files or no owner', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  await ignoreInCommon(main, 'node_modules/\n*.env\n')
  const a = join(root, 'a')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  const aTip = await finish(a, 'A.txt', 'A', 'Finish A')
  const b = join(root, 'b')
  await prepareWorktree(repo, b, 'ticket/test-run/B', base)
  const bTip = await finish(b, 'B.txt', 'B', 'Finish B')
  const run = join(root, 'run')
  const probes = (name) => join(run, 'probes', name)
  const candidates = (name) => join(run, 'candidates', name)
  const put = async (dir, file, data = 'x') => {
    await mkdir(join(dir, file, '..'), { recursive: true })
    await writeFile(join(dir, file), data)
  }

  // Leftovers that may go: regenerable output only (the checks ran, release never happened).
  await addProbe(repo, probes('built'), base)
  await put(probes('built'), 'node_modules/pkg/index.js')
  await addProbe(repo, probes('plain'), base)
  const published = await buildCandidate(repo, candidates('published'), base, aTip)
  await publishCandidate(repo, target, base, published)
  await put(candidates('published'), 'node_modules/pkg/index.js')
  const merged = await buildCandidate(repo, candidates('merged'), published, bTip)
  await put(candidates('merged'), 'node_modules/pkg/index.js')
  // Leftovers that must stay.
  await addProbe(repo, probes('secret'), base)
  await put(probes('secret'), 'local.env', 'secret')
  await addProbe(repo, probes('untracked'), base)
  await put(probes('untracked'), 'notes.txt', 'draft')
  await addProbe(repo, probes('detached-work'), base)
  await g(probes('detached-work'), 'config', 'user.name', 'DAG test')
  await g(probes('detached-work'), 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(probes('detached-work'), 'new.txt'), 'new')
  await g(probes('detached-work'), 'add', 'new.txt')
  await g(probes('detached-work'), 'commit', '-qm', 'Unpublished work')
  await mkdir(join(run, 'probes', 'foreign'), { recursive: true })
  await g(main, 'worktree', 'add', '--detach', probes('not-ours'), base)
  await mkdir(join(run, 'probes', 'not-a-worktree'))
  await put(join(run, 'probes', 'not-a-worktree'), 'keep.txt', 'mine')

  const results = await sweepCheckouts(repo, run)
  const by = Object.fromEntries(results.map((r) => [r.path.slice(run.length + 1).replace(/\\/g, '/'), r]))
  for (const name of ['probes/built', 'probes/plain', 'candidates/published', 'probes/foreign'])
    assert.equal(by[name].status, 'removed', name)
  for (const [name, reason] of [
    ['candidates/merged', /not reachable from any ref/],
    ['probes/secret', /ignored: "local\.env"/],
    ['probes/untracked', /local files|untracked: "notes\.txt"/],
    ['probes/detached-work', /not reachable from any ref/],
    ['probes/not-ours', /not a probe owned/],
    ['probes/not-a-worktree', /not a registered worktree/],
  ]) {
    assert.equal(by[name].status, 'skipped', name)
    assert.match(by[name].reason, reason, name)
  }
  assert.deepEqual((await readdir(join(run, 'probes'))).sort(), ['detached-work', 'not-a-worktree', 'not-ours', 'secret', 'untracked'])
  assert.deepEqual(await readdir(join(run, 'candidates')), ['merged'])
  assert.equal(await readFile(join(probes('secret'), 'local.env'), 'utf8'), 'secret')
  assert.equal(await readFile(join(run, 'probes', 'not-a-worktree', 'keep.txt'), 'utf8'), 'mine')
  assert.equal(await readFile(join(probes('untracked'), 'notes.txt'), 'utf8'), 'draft')
  // An unpublished candidate checkout and its pin both stay reachable.
  assert.equal(await g(main, 'cat-file', '-t', merged), 'commit')
  assert.equal(await g(main, 'show-ref', '--verify', '--hash', 'refs/dsh-agent-teams/candidates/' + merged), merged)

  // Tidying a kept one lets the next sweep take it; repeating is harmless.
  await rm(join(probes('secret'), 'local.env'))
  const again = await sweepCheckouts(repo, run)
  assert.equal(again.find((r) => r.path === probes('secret')).status, 'removed')
  assert.equal(again.find((r) => r.path === probes('not-ours')).status, 'skipped')
  assert.deepEqual(await sweepCheckouts(repo, join(root, 'no-such-run')), [])
  await assert.rejects(sweepCheckouts(repo, 'relative/run'), /absolute/)
})

const pins = (main) => g(main, 'for-each-ref', '--format=%(refname)', 'refs/dsh-agent-teams/candidates')

test('unpinCandidate is idempotent and a failed train preserves pins until checkout release', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const a = join(root, 'a')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  const aTip = await finish(a, 'A.txt', 'A', 'Finish A')
  const trial = join(root, 'candidates', 'trial')
  const candidate = await buildCandidate(repo, trial, base, aTip)
  assert.equal(await pins(main), 'refs/dsh-agent-teams/candidates/' + candidate)
  assert.equal(await unpinCandidate(repo, candidate), true)
  assert.equal(await unpinCandidate(repo, candidate), false)
  await releaseCandidate(repo, trial, candidate)

  // The second source already belongs to the train base, which fails the train after one merge.
  const train = join(root, 'candidates', 'train')
  const error = await buildTrain(repo, train, base, [aTip, base]).then(
    () => null,
    (err) => err,
  )
  assert.match(error.message, /already belongs/)
  assert.equal(error.sourceSha, base)
  assert.equal(error.headSha, await resolveRef(train, 'HEAD'))
  assert.deepEqual(error.merges, [{ sourceSha: aTip, sha: error.headSha }])
  assert.deepEqual(error.unpinFailures, [])
  assert.equal(await pins(main), 'refs/dsh-agent-teams/candidates/' + error.headSha)
  // The checkout is clean at the last merge, so the caller can release it.
  await releaseCandidate(repo, train, error.headSha)
  await assert.rejects(access(train))
  for (const m of error.merges) await unpinCandidate(repo, m.sha)
  assert.equal(await pins(main), '')
})

test('sweeping pins drops only a pin whose commit is reachable elsewhere and held by no checkout', async (t) => {
  const { root, main, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const [a, b, c] = ['a', 'b', 'c'].map((id) => join(root, id))
  const tips = []
  for (const [id, dir] of [['A', a], ['B', b], ['C', c]]) {
    await prepareWorktree(repo, dir, 'ticket/test-run/' + id, base)
    tips.push(await finish(dir, id + '.txt', id, 'Finish ' + id))
  }
  // Integrated: published, but its pin was left behind (the housekeeping delete failed).
  const trialA = join(root, 'candidates', 'a')
  const integrated = await buildCandidate(repo, trialA, base, tips[0])
  await releaseCandidate(repo, trialA, integrated)
  await publishCandidate(repo, target, base, integrated)
  await g(main, 'update-ref', 'refs/dsh-agent-teams/candidates/' + integrated, integrated)
  // Live: a candidate checkout still stands on the unpublished merge.
  const live = await buildCandidate(repo, join(root, 'candidates', 'b'), integrated, tips[1])
  // Orphan: the checkout is gone and nothing else holds the unpublished merge.
  const trialC = join(root, 'candidates', 'c')
  const orphan = await buildCandidate(repo, trialC, integrated, tips[2])
  await releaseCandidate(repo, trialC, orphan)
  // Not ours: a ref in the pin namespace whose name is not a commit ID.
  await g(main, 'update-ref', 'refs/dsh-agent-teams/candidates/hand-made', base)

  const results = await sweepCandidatePins(repo)
  const by = Object.fromEntries(results.map((r) => [r.path.replace('refs/dsh-agent-teams/candidates/', ''), r]))
  assert.equal(by[integrated].status, 'removed')
  assert.equal(by[orphan].status, 'skipped')
  assert.match(by[orphan].reason, /not reachable/)
  assert.equal(by['hand-made'].status, 'skipped')
  assert.match(by['hand-made'].reason, /not a pin/)
  // The live candidate's pin is left to its checkout: no entry, still pinned.
  assert.equal(live in by, false)
  assert.deepEqual((await pins(main)).split('\n').sort(), [live, orphan, 'hand-made'].map((x) => 'refs/dsh-agent-teams/candidates/' + x).sort())
  // The unpublished merges stay reachable; nothing was lost.
  for (const sha of [live, orphan]) assert.equal(await g(main, 'cat-file', '-t', sha), 'commit')
  // Repeating changes nothing more.
  assert.deepEqual((await sweepCandidatePins(repo)).filter((r) => r.status === 'removed'), [])
  // Once the live checkout is released, its merge is an unreachable orphan too, and is still kept.
  await releaseCandidate(repo, join(root, 'candidates', 'b'), live)
  assert.equal((await sweepCandidatePins(repo)).find((r) => r.path.endsWith(live)).status, 'skipped')
})

test('a content conflict names the files and aborts the trial; the ticket resolves it on its own branch', async (t) => {
  const { root, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const a = join(root, 'task-a'),
    b = join(root, 'task-b'),
    conflict = join(root, 'candidate')
  await prepareWorktree(repo, a, 'ticket/test-run/A', base)
  await prepareWorktree(repo, b, 'ticket/test-run/B', base)
  const aTip = await finish(a, 'common.txt', 'A\n', 'A')
  const bTip = await finish(b, 'common.txt', 'B\n', 'B')
  const first = await buildCandidate(repo, join(root, 'first'), base, aTip)
  await publishCandidate(repo, target, base, first)
  const err = await buildCandidate(repo, conflict, first, bTip).then(
    () => assert.fail('expected a conflict'),
    (e) => e,
  )
  assert.match(err.message, /Trial merge conflicts with the integration tip in: common\.txt/)
  assert.deepEqual(err.conflicts, ['common.txt'])
  // The plugin-owned trial is back at the tip with no merge in progress. (Its
  // cleanliness is checked below by reusing it: buildCandidate refuses local changes.)
  assert.equal(await resolveRef(conflict, 'HEAD'), first)
  await assert.rejects(g(conflict, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'))
  assert.equal(await resolveRef(repo, target), first)
  assert.equal(await resolveRef(b, 'HEAD'), bTip, 'the worker commit is untouched')
  // The ticket merges the tip on its own branch; the next trial in the same checkout is clean.
  await g(b, 'merge', '--no-edit', first).catch(() => {})
  const resolved = await finish(b, 'common.txt', 'A+B\n', 'Merge the tip into B')
  const candidate = await buildCandidate(repo, conflict, first, resolved)
  await assertMergeParents(repo, candidate, first, resolved)
  assert.equal(await g(conflict, 'show', 'HEAD:common.txt'), 'A+B')
})

// Publishes each ticket tip onto the integration branch through an exact trial merge.
async function land(repo, root, tips) {
  let tip = await resolveRef(repo, target)
  for (const [i, source] of tips.entries()) {
    const trial = join(root, 'trial-' + i)
    const candidate = await buildCandidate(repo, trial, tip, source)
    tip = await publishCandidate(repo, target, tip, candidate)
    await releaseCandidate(repo, trial, candidate)
  }
  return tip
}

test('cleanup removes only merged clean ticket worktrees and branches; integration and main keep their commits', async (t) => {
  const { root, repo, base, main } = await fixture(t)
  await initIntegration(repo, target, base)
  const owned = join(root, 'worktrees')
  const slot = (id) => join(owned, 'tickets', id)
  const branch = (id) => 'ticket/test-run/' + id
  const tips = {}
  for (const id of ['A', 'B', 'C']) {
    await prepareWorktree(repo, slot(id), branch(id), base)
    tips[id] = await finish(slot(id), id + '.txt', id, 'Finish ' + id)
  }
  // A and C are merged; B never lands.
  await land(repo, root, [tips.A, tips.C])
  await writeFile(join(slot('C'), 'notes.txt'), 'uncommitted')
  const before = { main: await resolveRef(repo, 'main'), target: await resolveRef(repo, target) }
  const request = (id) => ({ path: slot(id), branch: branch(id), target, baseRef: 'main', root: owned })

  assert.deepEqual(await cleanupWorktree(repo, request('A')), { status: 'cleaned' })
  await assert.rejects(access(slot('A')))
  assert.equal(await localRefExists(repo, 'refs/heads/' + branch('A')), false)
  // Repeating a finished cleanup is not an error.
  assert.equal((await cleanupWorktree(repo, request('A'))).status, 'cleaned')

  const unmerged = await cleanupWorktree(repo, request('B'))
  assert.equal(unmerged.status, 'skipped')
  assert.match(unmerged.reason, /not merged/)
  await access(slot('B'))
  assert.equal(await resolveRef(repo, branch('B')), tips.B)

  const dirty = await cleanupWorktree(repo, request('C'))
  assert.equal(dirty.status, 'skipped')
  assert.match(dirty.reason, /uncommitted/)
  assert.equal(await readFile(join(slot('C'), 'notes.txt'), 'utf8'), 'uncommitted')
  assert.equal(await resolveRef(repo, branch('C')), tips.C)

  assert.equal(await localRefExists(repo, 'refs/heads/main'), true)
  assert.equal(await localRefExists(repo, target), true)
  assert.deepEqual({ main: await resolveRef(repo, 'main'), target: await resolveRef(repo, target) }, before)
  assert.equal(await g(main, 'branch', '--show-current'), 'main')
  assert.equal(await g(main, 'config', '--get-regexp', '^branch\\.ticket/test-run/A\\.').catch(() => ''), '')
})

test('cleanup keeps a worktree with tracked changes, untracked or ignored files and names them', async (t) => {
  const { root, repo, base, main } = await fixture(t)
  await initIntegration(repo, target, base)
  // Local settings must not hide anything from the guard.
  await g(main, 'config', 'status.showUntrackedFiles', 'no')
  const owned = join(root, 'worktrees')
  const slot = (id) => join(owned, 'tickets', id)
  const branch = (id) => 'ticket/test-run/' + id
  const tips = []
  for (const id of ['tracked', 'untracked', 'ignored', 'ignoredDir', 'mixed', 'many', 'clean']) {
    await prepareWorktree(repo, slot(id), branch(id), base)
    await finish(slot(id), '.gitignore', '*.env\ncache/\n', 'Ignore local data ' + id)
    tips.push(await finish(slot(id), id + '.txt', id, 'Finish ' + id))
  }
  await land(repo, root, tips)
  const request = (id) => ({ path: slot(id), branch: branch(id), target, baseRef: 'main', root: owned })
  const skipped = async (id, ...patterns) => {
    const result = await cleanupWorktree(repo, request(id))
    assert.equal(result.status, 'skipped', id)
    for (const pattern of patterns) assert.match(result.reason, pattern)
    assert.equal(await localRefExists(repo, 'refs/heads/' + branch(id)), true)
    return result.reason
  }

  await writeFile(join(slot('tracked'), 'tracked.txt'), 'edited')
  await skipped('tracked', /tracked changes: "tracked\.txt"/)
  assert.equal(await readFile(join(slot('tracked'), 'tracked.txt'), 'utf8'), 'edited')

  await writeFile(join(slot('untracked'), 'notes.txt'), 'draft')
  await skipped('untracked', /untracked: "notes\.txt"/)
  assert.equal(await readFile(join(slot('untracked'), 'notes.txt'), 'utf8'), 'draft')

  await writeFile(join(slot('ignored'), 'local.env'), 'keep me')
  await skipped('ignored', /ignored: "local\.env"/)
  assert.equal(await readFile(join(slot('ignored'), 'local.env'), 'utf8'), 'keep me')

  await mkdir(join(slot('ignoredDir'), 'cache'))
  await writeFile(join(slot('ignoredDir'), 'cache', 'data.bin'), 'keep me too')
  await skipped('ignoredDir', /ignored: "cache\/"/)
  assert.equal(await readFile(join(slot('ignoredDir'), 'cache', 'data.bin'), 'utf8'), 'keep me too')

  await writeFile(join(slot('mixed'), 'mixed.txt'), 'edited')
  await writeFile(join(slot('mixed'), 'notes.txt'), 'draft')
  await writeFile(join(slot('mixed'), 'local.env'), 'secret')
  const mixed = await skipped('mixed', /tracked changes: "mixed\.txt"/, /untracked: "notes\.txt"/, /ignored: "local\.env"/)
  assert.doesNotMatch(mixed, /secret/)

  // A long list stays short enough to read and to survive the board's diagnostic limit.
  for (let i = 0; i < 40; i++) await writeFile(join(slot('many'), 'file-' + i + '.env'), 'x')
  const many = await skipped('many', /ignored: /, /and 35 more/)
  assert.ok(many.length < 2200, many)

  // A skipped worktree is cleaned once it is tidied, and repeating that stays harmless.
  await rm(join(slot('ignored'), 'local.env'))
  assert.deepEqual(await cleanupWorktree(repo, request('ignored')), { status: 'cleaned' })
  await assert.rejects(access(slot('ignored')))
  assert.deepEqual(await cleanupWorktree(repo, request('ignored')), { status: 'cleaned' })
  assert.deepEqual(await cleanupWorktree(repo, request('clean')), { status: 'cleaned' })
  assert.equal(await localRefExists(repo, 'refs/heads/' + branch('clean')), false)
  assert.equal(await readFile(join(slot('mixed'), 'local.env'), 'utf8'), 'secret')
})

test('cleanup removes a worktree whose only ignored files are build and cache output', async (t) => {
  const { root, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const owned = join(root, 'worktrees')
  const slot = (id) => join(owned, 'tickets', id)
  const branch = (id) => 'ticket/test-run/' + id
  const ignore = 'node_modules/\n.venv/\n__pycache__/\n*.pyc\n*.egg-info/\ntarget/\n*.env\n'
  const tips = []
  for (const id of ['built', 'builtWithEnv']) {
    await prepareWorktree(repo, slot(id), branch(id), base)
    await finish(slot(id), '.gitignore', ignore, 'Ignore build output ' + id)
    await mkdir(join(slot(id), 'app', 'src-tauri'), { recursive: true })
    await finish(slot(id), 'app/src-tauri/Cargo.toml', '[package]\nname = "app"\n', 'Add Rust package ' + id)
    tips.push(await finish(slot(id), id + '.txt', id, 'Finish ' + id))
  }
  await land(repo, root, tips)
  const request = (id) => ({ path: slot(id), branch: branch(id), target, baseRef: 'main', root: owned })
  for (const id of ['built', 'builtWithEnv']) {
    for (const dir of ['node_modules/pkg', '.venv/bin', 'pkg/__pycache__', 'pkg.egg-info', 'app/src-tauri/target/debug'])
      await mkdir(join(slot(id), dir), { recursive: true })
    await writeFile(join(slot(id), 'node_modules', 'pkg', 'index.js'), 'x')
    await writeFile(join(slot(id), 'app', 'src-tauri', 'target', 'debug', 'app'), 'x')
    await writeFile(join(slot(id), 'mod.pyc'), 'x')
  }
  await writeFile(join(slot('builtWithEnv'), 'local.env'), 'keep me')

  const kept = await cleanupWorktree(repo, request('builtWithEnv'))
  assert.equal(kept.status, 'skipped')
  // The reason names only what blocks, not the regenerable output beside it.
  assert.match(kept.reason, /ignored: "local\.env"\)/)
  assert.doesNotMatch(kept.reason, /node_modules|\.venv|target|pyc/)
  assert.equal(await readFile(join(slot('builtWithEnv'), 'local.env'), 'utf8'), 'keep me')

  assert.deepEqual(await cleanupWorktree(repo, request('built')), { status: 'cleaned' })
  await assert.rejects(access(slot('built')))
  assert.equal(await localRefExists(repo, 'refs/heads/' + branch('built')), false)
})

test('only whole build and cache segments count as regenerable', () => {
  for (const entry of ['node_modules/', 'x.egg-info/', 'src/__pycache__/', 'm.pyc', 'gen/permissions/autogenerated/', '.DS_Store'])
    assert.equal(isRegenerable(entry), true, entry)
  // Unambiguous caches count at any depth, as in a monorepo.
  for (const entry of ['packages/x/node_modules/', 'a/b/.venv/', 'a/b/c/.pytest_cache/', 'packages/x/node_modules/pkg/index.js'])
    assert.equal(isRegenerable(entry), true, entry)
  // Generic output names count at the repository root.
  for (const entry of ['target/', 'dist/', 'build/', 'coverage/', 'dist/bundle.js', 'build/out/app.o', 'coverage/lcov.info'])
    assert.equal(isRegenerable(entry), true, entry)
  for (const entry of ['cache/', '.env', 'data/', 'my_node_modules/', 'target', 'targets/', 'notes.txt', 'build.sh', 'autogenerated/'])
    assert.equal(isRegenerable(entry), false, entry)
})

test('generic output directories count only at the repository root or a package root', () => {
  const underPackages = (dir) => dir === 'a/b' || dir === 'packages/x'
  // Nested, and nothing says the parent is a package: this is user data.
  for (const entry of ['a/b/target/', 'config/build/', 'data/target/', 'notes/coverage/', 'x/dist/index.js'])
    assert.equal(isRegenerable(entry), false, entry)
  for (const entry of ['a/b/target/', 'a/b/target/debug/app', 'packages/x/dist/', 'packages/x/coverage/lcov.info'])
    assert.equal(isRegenerable(entry, underPackages), true, entry)
  // A package root elsewhere does not vouch for other directories.
  for (const entry of ['config/build/', 'data/target/', 'a/target/', 'a/b/c/target/'])
    assert.equal(isRegenerable(entry, underPackages), false, entry)
})

test('credentials and local data are never regenerable, even inside output directories', () => {
  const everywhere = () => true
  for (const entry of [
    'config/build/credentials.json',
    'data/target/users.db',
    'dist/.env',
    'dist/.env.production',
    'build/server.key',
    'build/cert.pem',
    'target/app.sqlite',
    'build/credentials.json',
    'node_modules/pkg/.env',
    'coverage/secrets.yml',
    'packages/x/dist/id_rsa',
  ]) {
    assert.equal(isRegenerable(entry), false, entry)
    // Even when every directory is a package root, the file itself still blocks.
    assert.equal(isRegenerable(entry, everywhere), false, entry)
  }
  // Without a package root the whole directory fails the test, whatever the file is called.
  assert.equal(isRegenerable('notes/coverage/report-final.md'), false)
})

test('cleanup keeps a worktree whose ignored output holds credentials or sits outside a package root', async (t) => {
  const { root, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const owned = join(root, 'worktrees')
  const slot = (id) => join(owned, 'tickets', id)
  const branch = (id) => 'ticket/test-run/' + id
  const ids = ['dotenvInDist', 'dbInDist', 'credentialsInConfigBuild', 'dataTargetDir', 'cleanOutput']
  const tips = []
  for (const id of ids) {
    await prepareWorktree(repo, slot(id), branch(id), base)
    await finish(slot(id), '.gitignore', '.env\n*.db\nbuild/\ntarget/\nnode_modules/\n', 'Ignore ' + id)
    tips.push(await finish(slot(id), id + '.txt', id, 'Finish ' + id))
  }
  await land(repo, root, tips)
  const request = (id) => ({ path: slot(id), branch: branch(id), target, baseRef: 'main', root: owned })
  const put = async (id, file, data) => {
    await mkdir(join(slot(id), file, '..'), { recursive: true })
    await writeFile(join(slot(id), file), data)
  }
  await put('dotenvInDist', 'dist/.env', 'keep me')
  await put('dbInDist', 'dist/app.db', 'keep me')
  await put('credentialsInConfigBuild', 'config/build/credentials.json', 'keep me')
  await put('dataTargetDir', 'data/target/users.txt', 'keep me')
  await put('cleanOutput', 'node_modules/pkg/index.js', 'x')
  await put('cleanOutput', 'build/out.o', 'x')

  for (const [id, file, pattern] of [
    ['dotenvInDist', 'dist/.env', /ignored: "dist\/\.env"/],
    ['dbInDist', 'dist/app.db', /ignored: "dist\/app\.db"/],
    ['credentialsInConfigBuild', 'config/build/credentials.json', /ignored: "config\/build\/"/],
    ['dataTargetDir', 'data/target/users.txt', /ignored: "data\/target\/"/],
  ]) {
    const kept = await cleanupWorktree(repo, request(id))
    assert.equal(kept.status, 'skipped', id)
    assert.match(kept.reason, pattern, id)
    assert.equal(await readFile(join(slot(id), file), 'utf8'), 'keep me', id)
  }
  // Genuine root-level output still goes with the worktree.
  assert.deepEqual(await cleanupWorktree(repo, request('cleanOutput')), { status: 'cleaned' })
  await assert.rejects(access(slot('cleanOutput')))
})

test('cleanup inspects an ignored output directory for credentials before deleting it', async (t) => {
  const { root, repo, base } = await fixture(t)
  await initIntegration(repo, target, base)
  const owned = join(root, 'worktrees')
  const slot = (id) => join(owned, 'tickets', id)
  const branch = (id) => 'ticket/test-run/' + id
  const ids = ['secretInBuild', 'plainBuild']
  const tips = []
  for (const id of ids) {
    await prepareWorktree(repo, slot(id), branch(id), base)
    await finish(slot(id), '.gitignore', 'build/\n', 'Ignore the whole build directory ' + id)
    tips.push(await finish(slot(id), id + '.txt', id, 'Finish ' + id))
  }
  await land(repo, root, tips)
  const request = (id) => ({ path: slot(id), branch: branch(id), target, baseRef: 'main', root: owned })
  const put = async (id, file, data) => {
    await mkdir(join(slot(id), file, '..'), { recursive: true })
    await writeFile(join(slot(id), file), data)
  }
  await put('secretInBuild', 'build/out.js', 'bundle')
  await put('secretInBuild', 'build/.env', 'keep me')
  await put('plainBuild', 'build/out.js', 'bundle')

  const kept = await cleanupWorktree(repo, request('secretInBuild'))
  assert.equal(kept.status, 'skipped')
  assert.match(kept.reason, /ignored: "build\/\.env"/)
  assert.equal(await readFile(join(slot('secretInBuild'), 'build/.env'), 'utf8'), 'keep me')
  assert.equal(await readFile(join(slot('secretInBuild'), 'build/out.js'), 'utf8'), 'bundle')

  assert.deepEqual(await cleanupWorktree(repo, request('plainBuild')), { status: 'cleaned' })
  await assert.rejects(access(slot('plainBuild')))
})


test('cleanup refuses the integration branch, the base branch, foreign checkouts and paths outside its root', async (t) => {
  const { root, repo, base, main } = await fixture(t)
  await initIntegration(repo, target, base)
  const owned = join(root, 'worktrees')
  const before = { main: await resolveRef(repo, 'main'), target: await resolveRef(repo, target) }
  const request = { target, baseRef: 'main', root: owned }
  await assert.rejects(
    cleanupWorktree(repo, { ...request, path: join(owned, 'tickets', 'I'), branch: 'integration/test-run' }),
    /protected/,
  )
  await assert.rejects(
    cleanupWorktree(repo, { ...request, path: join(owned, 'tickets', 'M'), branch: 'main' }),
    /protected/,
  )
  // A base_ref naming any branch protects that branch, even one shaped like a ticket branch.
  const based = join(owned, 'tickets', 'base')
  await prepareWorktree(repo, based, 'ticket/old-run/base', base)
  await assert.rejects(
    cleanupWorktree(repo, { ...request, baseRef: 'ticket/old-run/base', path: based, branch: 'ticket/old-run/base' }),
    /protected/,
  )
  await access(based)
  // Another worktree has this ticket branch checked out.
  await assert.rejects(
    cleanupWorktree(repo, { ...request, path: join(owned, 'tickets', 'elsewhere'), branch: 'ticket/old-run/base' }),
    /checked out/,
  )
  const outside = join(root, 'outside', 'X')
  await prepareWorktree(repo, outside, 'ticket/test-run/X', base)
  await assert.rejects(
    cleanupWorktree(repo, { ...request, path: outside, branch: 'ticket/test-run/X' }),
    /worktree root/,
  )
  await access(outside)
  await assert.rejects(
    cleanupWorktree(repo, { ...request, root, path: main, branch: 'ticket/test-run/X' }),
    /main worktree/,
  )
  assert.equal(await localRefExists(repo, 'refs/heads/ticket/old-run/base'), true)
  assert.equal(await localRefExists(repo, 'refs/heads/ticket/test-run/X'), true)
  assert.deepEqual({ main: await resolveRef(repo, 'main'), target: await resolveRef(repo, target) }, before)
})

test('cleanup source never forces a worktree removal or a branch deletion', async () => {
  const source = await readFile(new URL('../src/git.mjs', import.meta.url), 'utf8')
  assert.match(source, /export async function cleanupWorktree/)
  assert.doesNotMatch(source, /'--force'|'-f'|'-D'/)
})

test('checks use exact argv, stop on nonzero exit, timeout and honor cancellation', async (t) => {
  const { main } = await fixture(t)
  const literal = '$(echo injected) && echo shell expanded'
  const checks = await runChecks(main, [
    [process.execPath, '-e', 'process.stdout.write(process.argv[1])', literal],
  ])
  assert.equal(checks[0].stdout, literal)
  await assert.rejects(runChecks(main, [[process.execPath, '-e', 'process.exit(3)']]), /failed/)
  await assert.rejects(
    runChecks(main, [[process.execPath, '-e', 'setTimeout(()=>{},60000)']], { timeoutMs: 50 }),
    /timed out/,
  )
  const interrupted = new AbortController()
  const late = runChecks(main, [[process.execPath, '-e', 'setTimeout(()=>{},60000)']], {
    signal: interrupted.signal,
  })
  setTimeout(() => interrupted.abort(), 30)
  await assert.rejects(late, /cancelled/)
})

test('Windows .cmd checks run through cmd.exe without shell injection', { skip: process.platform !== 'win32' }, async (t) => {
  const { root, main } = await fixture(t)
  const bin = join(root, 'bin dir')
  await mkdir(bin)
  const script = join(bin, 'check.cmd')
  await writeFile(script, '@echo off\r\necho cmd-ok %1 %2\r\n')
  const [result] = await runChecks(main, [[script, 'a b', 'C:\\trailing\\']])
  assert.equal(result.stdout.trim(), 'cmd-ok "a b" "C:\\trailing\\\\"')

  const previous = process.env.PATH
  process.env.PATH = bin + ';' + previous
  t.after(() => (process.env.PATH = previous))
  const [bare] = await runChecks(main, [['check', 'x']])
  assert.match(bare.stdout, /cmd-ok "x"/)

  const marker = join(root, 'injected.txt')
  for (const arg of ['a & echo x > "' + marker + '"', '%PATH%', 'a | b', 'a"b', '!x!', 'a^b', 'line\nbreak']) {
    await assert.rejects(runChecks(main, [[script, arg]]), /cmd\.exe metacharacter/)
  }
  await assert.rejects(access(marker))
})

for (const mode of ['timeout', 'cancel']) {
  test('check ' + mode + ' kills the whole process tree', async (t) => {
    const { root, main } = await fixture(t)
    const pidFile = join(root, 'grandchild.pid')
    // On Windows libuv puts node children in a kill-on-close job; breaking away
    // models grandchildren of non-node tools, which nothing kills implicitly.
    const parent = [
      "const { spawn } = require('node:child_process')",
      "const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: process.platform === 'win32' })",
      "require('node:fs').writeFileSync(process.argv[1], String(c.pid))",
      'setInterval(()=>{},1000)',
    ].join(';')
    let grandchild
    t.after(() => {
      try {
        if (grandchild) process.kill(grandchild, 'SIGKILL')
      } catch {}
    })
    const alive = (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        return err.code === 'EPERM'
      }
    }
    const interrupted = new AbortController()
    const pending = runChecks(main, [[process.execPath, '-e', parent, pidFile]], {
      timeoutMs: mode === 'timeout' ? 2000 : 60_000,
      signal: interrupted.signal,
    })
    if (mode === 'cancel') {
      const started = Date.now()
      while (Date.now() - started < 10_000) {
        try {
          await access(pidFile)
          break
        } catch {
          await new Promise((r) => setTimeout(r, 25))
        }
      }
      interrupted.abort()
    }
    await assert.rejects(pending, mode === 'timeout' ? /timed out/ : /cancelled/)
    grandchild = Number(await readFile(pidFile, 'utf8'))
    assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0)
    const deadline = Date.now() + 3000
    while (alive(grandchild) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.equal(alive(grandchild), false, 'grandchild ' + grandchild + ' survived the ' + mode)
  })
}

test('checked probe integrity includes the index, detached HEAD and exact revision', async (t) => {
  const { repo, base, root } = await fixture(t)
  const probe = await addProbe(repo, join(root, 'probe'), base)
  await writeFile(join(probe, 'report.txt'), 'untracked report')
  assert.equal(await assertCheckedTree(repo, probe, base), base)
  await g(probe, 'add', 'report.txt')
  await assert.rejects(assertCheckedTree(repo, probe, base), /index or tracked files changed/)
  await g(probe, 'commit', '-qm', 'report')
  await assert.rejects(assertCheckedTree(repo, probe, base), /HEAD, index or tracked files changed/)
  await g(probe, 'switch', '-c', 'unexpected', base)
  await assert.rejects(assertCheckedTree(repo, probe, base), /HEAD, index or tracked files changed/)
})
