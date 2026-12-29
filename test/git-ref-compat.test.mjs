import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as realExecFile } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { promisify } from 'node:util'

const exec = promisify(realExecFile)
const calls = []
let modernFailure = null
let legacyFailure = null
let legacyWorktree = false
let invalidLegacyWorktree = false
function failure(code, stderr) {
  return Object.assign(new Error(stderr || 'git command failed'), { code, stderr, stdout: '' })
}

// Only the newer option is emulated; all legacy commands and repository writes
// go through the real host Git. No executable or PATH replacement is needed.
function compatibilityExecFile() { throw new Error('Expected promisified execFile') }
compatibilityExecFile[promisify.custom] = async (program, args, options) => {
  if (legacyWorktree && args.join(' ') === 'worktree list --porcelain -z') {
    throw failure(129, "error: unknown switch `z'")
  }
  if (invalidLegacyWorktree && args.join(' ') === 'worktree list --porcelain') {
    const { stdout, stderr } = await exec(program, args, options)
    return { stdout: stdout.replace(/HEAD /, 'ambiguous\nHEAD '), stderr }
  }
  if (args[0] === 'show-ref') {
    calls.push(args)
    if (args[1] === '--exists' && modernFailure) throw modernFailure
    if (args[1] === '--verify' && legacyFailure) throw legacyFailure
  }
  return exec(program, args, options)
}
const key = Symbol.for('dsh-test-git-ref-compat')
globalThis[key] = compatibilityExecFile
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:child_process' && new URL(context.parentURL).pathname.endsWith('/src/git.mjs')) {
      return {
        url: 'data:text/javascript,' + encodeURIComponent(
          'export { spawn } from "node:child_process"; export const execFile = globalThis[Symbol.for("dsh-test-git-ref-compat")]',
        ),
        shortCircuit: true,
      }
    }
    return next(specifier, context)
  },
})
const git = await import('../src/git.mjs')
hook.deregister()
delete globalThis[key]
const { Coordinator } = await import('../src/coordinator.mjs')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ref-compat-'))
  t.after(async () => {
    modernFailure = legacyFailure = null
    legacyWorktree = invalidLegacyWorktree = false
    calls.length = 0
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  const g = async (...args) => (await exec('git', args, { cwd, windowsHide: true })).stdout.trim()
  await g('init', '-q', '-b', 'main')
  await g('config', 'user.name', 'Git compatibility test')
  await g('config', 'user.email', 'test@example.invalid')
  await g('config', 'commit.gpgSign', 'false')
  await g('commit', '--allow-empty', '-qm', 'seed')
  return { cwd, g, repo: await git.repoInfo(cwd), base: await g('rev-parse', 'HEAD') }
}

test('legacy Git distinguishes exact missing, loose and packed local refs', async t => {
  const { repo, g, base } = await fixture(t)
  modernFailure = failure(129, "error: unknown option `exists'")
  const ref = 'refs/heads/integration/compat'
  await g('update-ref', 'refs/tags/integration/compat', base)
  await g('update-ref', 'refs/remotes/origin/integration/compat', base)
  assert.equal(await git.localRefExists(repo, ref), false)
  await git.initIntegration(repo, ref, base)
  assert.equal(await git.localRefExists(repo, ref), true)
  await g('pack-refs', '--all', '--prune')
  assert.equal(await git.localRefExists(repo, ref), true)
  await assert.rejects(git.localRefExists(repo, 'refs/heads/bad..ref'))
  assert.ok(calls.some(args => args.join(' ') === 'show-ref --verify --quiet ' + ref))
})

test('modern lookup errors and legacy operational failures are not treated as missing', async t => {
  const { repo } = await fixture(t)
  const ref = 'refs/heads/main'
  modernFailure = failure(1, 'error: unable to read reference')
  await assert.rejects(git.localRefExists(repo, ref), { code: 1 })
  assert.equal(calls.some(args => args[1] === '--verify'), false)
  modernFailure = failure(129, "error: unknown option `exists'")
  legacyFailure = failure(128, 'fatal: bad ref')
  await assert.rejects(git.localRefExists(repo, ref), { code: 128 })
  legacyFailure = failure(1, 'error: reference lookup failed')
  await assert.rejects(git.localRefExists(repo, ref), { code: 1 })
})

test('coordinator can initialize an integration branch on legacy Git', async t => {
  const { cwd, repo, base } = await fixture(t)
  modernFailure = failure(129, "error: unknown option `exists'")
  legacyWorktree = true
  const co = new Coordinator({
    requireApproval: true,
    launch: async () => assert.fail('staged runs must not dispatch'),
  })
  const runId = 'legacy-ref-start'
  const ref = 'refs/heads/integration/' + runId
  try {
    const staged = await co.start({
      cwd, parentId: 'captain', runId,
      manifest: { spec_id: runId, tickets: [{ id: 'A', title: 'Test compatibility' }] },
    })
    assert.equal(staged.mode, 'staged')
    assert.equal(await git.localRefExists(repo, ref), true)
    assert.equal(await git.resolveRef(repo, ref), base)
  } finally {
    await co.close()
  }
})

test('legacy worktree listing refuses ambiguous records before claiming a branch', async t => {
  const { repo, base } = await fixture(t)
  legacyWorktree = invalidLegacyWorktree = true
  const ref = 'refs/heads/integration/ambiguous'
  await assert.rejects(git.initIntegration(repo, ref, base), /ambiguous|legacy worktree/i)
  assert.equal(await git.localRefExists(repo, ref), false)
})

test('legacy list preserves actual linked-worktree ownership and refuses occupied integration refs', async t => {
  const { cwd, repo, g, base } = await fixture(t)
  legacyWorktree = true
  const ref = 'refs/heads/integration/occupied'
  await git.initIntegration(repo, ref, base)
  const linked = join(cwd, '..', 'linked tree')
  await g('worktree', 'add', '--', linked, 'integration/occupied')
  await g('worktree', 'lock', '--reason', 'test lock', linked)
  const normalized = await git.worktreePorcelain(repo)
  assert.equal(normalized, await g('worktree', 'list', '--porcelain', '-z'))
  await assert.rejects(git.initIntegration(repo, ref, base), /checked out in a worktree/)
  assert.equal(await git.resolveRef(repo, ref), base)
})
