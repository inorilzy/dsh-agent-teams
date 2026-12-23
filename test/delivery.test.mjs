import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { Coordinator } from '../src/coordinator.mjs'
import { mountApproval, readLedger, RunCatalog } from '../src/dashboard.mjs'
import {
  buildPrMeta,
  createDraftPr,
  detectPrProvider,
  mergeFastForward,
  parseGitHubPrUrl,
  parseGitLabMrOutput,
  parseRemoteHost,
  sanitizePushOptionValue,
} from '../src/delivery.mjs'
import * as git from '../src/git.mjs'
import { normalizeManifest, RunStore } from '../src/store.mjs'

const exec = promisify(execFile)

async function runGit(cwd, ...args) {
  const { stdout } = await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })
  return stdout.trim()
}

async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await runGit(dir, 'init', '-b', 'main')
  await runGit(dir, 'config', 'core.autocrlf', 'false')
  await runGit(dir, 'config', 'user.name', 'Test User')
  await runGit(dir, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(dir, 'README.md'), 'init\n')
  await runGit(dir, 'add', 'README.md')
  await runGit(dir, 'commit', '-m', 'initial commit')
  return git.repoInfo(dir)
}

async function initBareRemote(dir, { withGitLabHook = false, captureFile = null } = {}) {
  await mkdir(dir, { recursive: true })
  await runGit(dir, 'init', '--bare', '-b', 'main')
  await runGit(dir, 'config', 'receive.advertisePushOptions', 'true')
  if (withGitLabHook && captureFile) {
    await mkdir(join(dir, 'hooks'), { recursive: true })
    const hookPath = join(dir, 'hooks', 'post-receive')
    const safeCapture = captureFile.replace(/\\/g, '/')
    const script = [
      '#!/bin/sh',
      `out="${safeCapture}"`,
      'count="${GIT_PUSH_OPTION_COUNT:-0}"',
      'echo "COUNT=$count" > "$out"',
      'i=0',
      'while [ "$i" -lt "$count" ]; do',
      '  eval "val=\\$GIT_PUSH_OPTION_$i"',
      '  echo "OPT_$i=$val" >> "$out"',
      '  i=$((i + 1))',
      'done',
      'echo "View merge request for branch:" >&2',
      'echo "  http://192.168.1.50:8080/corp/app/-/merge_requests/17" >&2',
      'exit 0',
      '',
    ].join('\n')
    await writeFile(hookPath, script, 'utf8')
    await chmod(hookPath, 0o755).catch(() => {})
  }
}

async function waitFor(check, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('Timed out waiting for condition')
}

test('detectPrProvider routes GitHub to github and LAN/self-hosted GitLab to gitlab', () => {
  assert.equal(parseRemoteHost('https://github.com/org/repo.git'), 'github.com')
  assert.equal(parseRemoteHost('git@github.com:org/repo.git'), 'github.com')
  assert.equal(parseRemoteHost('http://192.168.1.50:8080/corp/app.git'), '192.168.1.50')
  assert.equal(parseRemoteHost('git@10.0.0.12:team/service.git'), '10.0.0.12')
  assert.equal(parseRemoteHost('ssh://git@gitlab.corp.local:2222/a/b.git'), 'gitlab.corp.local')

  assert.equal(detectPrProvider('https://github.com/org/repo.git', 'auto'), 'github')
  assert.equal(detectPrProvider('git@github.com:org/repo.git', 'auto'), 'github')
  assert.equal(detectPrProvider('http://192.168.1.50:8080/corp/app.git', 'auto'), 'gitlab')
  assert.equal(detectPrProvider('git@10.0.0.12:team/service.git', 'auto'), 'gitlab')
  assert.equal(detectPrProvider('https://git.company.internal/team/app.git', 'auto'), 'gitlab')
  assert.equal(detectPrProvider('https://github.com/org/repo.git', 'gitlab'), 'gitlab')
  assert.equal(detectPrProvider('https://git.company.internal/team/app.git', 'github'), 'github')
})

test('parseGitLabMrOutput, parseGitHubPrUrl, and sanitizePushOptionValue handle LAN URLs and control chars', () => {
  assert.deepEqual(
    parseGitLabMrOutput('remote: View merge request:\nremote:   http://192.168.1.50:8080/corp/app/-/merge_requests/42\n'),
    { url: 'http://192.168.1.50:8080/corp/app/-/merge_requests/42', number: 42 },
  )
  assert.deepEqual(
    parseGitLabMrOutput('remote: https://gitlab.corp.local/group/sub/merge_requests/9.'),
    { url: 'https://gitlab.corp.local/group/sub/merge_requests/9', number: 9 },
  )
  assert.deepEqual(
    parseGitHubPrUrl('https://github.com/org/repo/pull/123\n'),
    { url: 'https://github.com/org/repo/pull/123', number: 123 },
  )
  assert.equal(sanitizePushOptionValue('hello\r\nworld\0  test', 50), 'hello world test')
  const meta = buildPrMeta({
    runId: 'run-1',
    specId: 'my-spec',
    tipSha: 'a'.repeat(40),
    baseRef: 'main',
    tickets: [{ id: 'T1', title: 'Add delivery', status: 'INTEGRATED' }],
  })
  assert.equal(meta.title, 'DAG(run-1): my-spec')
  assert.ok(!/[\r\n\0]/.test(meta.singleLineDescription))
})

test('mergeFastForward merges clean main and deletes integration branch; handles unchecked-out main, dirty tree, and diverged main', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-delivery-ff-'))
  try {
    const repo = await initRepo(join(base, 'repo'))
    const baseSha = await git.resolveRef(repo, 'main')
    const targetRef = 'refs/heads/integration/run-clean'
    await git.initIntegration(repo, targetRef, 'main')

    // Add a commit onto integration branch via a temporary worktree
    const wt = join(base, 'wt-commit')
    await runGit(repo.root, 'worktree', 'add', '--detach', wt, baseSha)
    await writeFile(join(wt, 'feature.txt'), 'hello\n')
    await runGit(wt, 'add', 'feature.txt')
    await runGit(wt, 'commit', '-m', 'add feature')
    const tipSha = await runGit(wt, 'rev-parse', 'HEAD')
    await runGit(repo.root, 'worktree', 'remove', '--', wt)
    await runGit(repo.root, 'update-ref', targetRef, tipSha, baseSha)

    // 1. Dirty tracked change on main blocks fast-forward with fallbackEligible=true
    await writeFile(join(repo.root, 'README.md'), 'dirty edit\n')
    const dirtyRes = await mergeFastForward(repo, { targetRef, baseRef: 'main', tipSha })
    assert.equal(dirtyRes.ok, false)
    assert.equal(dirtyRes.fallbackEligible, true)
    assert.equal(await git.localRefExists(repo, targetRef), true)
    assert.equal(await git.resolveRef(repo, 'main'), baseSha)

    // Restore clean main -> fast-forward succeeds and deletes integration branch
    await writeFile(join(repo.root, 'README.md'), 'init\n')
    const okRes = await mergeFastForward(repo, { targetRef, baseRef: 'main', tipSha })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.targetBranch, 'main')
    assert.equal(okRes.branchDeleted, true)
    assert.equal(await git.resolveRef(repo, 'main'), tipSha)
    assert.equal(await git.localRefExists(repo, targetRef), false)
    assert.equal(await readFile(join(repo.root, 'feature.txt'), 'utf8'), 'hello\n')

    // 2. Unchecked-out main (working tree is on another dirty branch): CAS updates main without touching working tree
    await runGit(repo.root, 'checkout', '-b', 'feature/wip')
    await writeFile(join(repo.root, 'README.md'), 'wip on other branch\n')
    const ref2 = 'refs/heads/integration/run-unoccupied'
    await git.initIntegration(repo, ref2, 'main')
    const wt2 = join(base, 'wt-commit-2')
    await runGit(repo.root, 'worktree', 'add', '--detach', wt2, tipSha)
    await writeFile(join(wt2, 'second.txt'), 'second\n')
    await runGit(wt2, 'add', 'second.txt')
    await runGit(wt2, 'commit', '-m', 'second commit')
    const tip2 = await runGit(wt2, 'rev-parse', 'HEAD')
    await runGit(repo.root, 'worktree', 'remove', '--', wt2)
    await runGit(repo.root, 'update-ref', ref2, tip2, tipSha)

    const casRes = await mergeFastForward(repo, { targetRef: ref2, baseRef: 'main', tipSha: tip2 })
    assert.equal(casRes.ok, true)
    assert.equal(casRes.branchDeleted, true)
    assert.equal(await git.resolveRef(repo, 'main'), tip2)
    assert.equal(await git.localRefExists(repo, ref2), false)
    assert.equal(await readFile(join(repo.root, 'README.md'), 'utf8'), 'wip on other branch\n')

    // 3. Diverged main (non-ff) returns ok: false, fallbackEligible: true
    await runGit(repo.root, 'checkout', '--', 'README.md')
    await runGit(repo.root, 'checkout', 'main')
    const ref3 = 'refs/heads/integration/run-diverged'
    await git.initIntegration(repo, ref3, 'main')
    const wt3 = join(base, 'wt-commit-3')
    await runGit(repo.root, 'worktree', 'add', '--detach', wt3, tip2)
    await writeFile(join(wt3, 'branch-only.txt'), 'branch\n')
    await runGit(wt3, 'add', 'branch-only.txt')
    await runGit(wt3, 'commit', '-m', 'branch commit')
    const tip3 = await runGit(wt3, 'rev-parse', 'HEAD')
    await runGit(repo.root, 'worktree', 'remove', '--', wt3)
    await runGit(repo.root, 'update-ref', ref3, tip3, tip2)

    await writeFile(join(repo.root, 'main-only.txt'), 'main moved\n')
    await runGit(repo.root, 'add', 'main-only.txt')
    await runGit(repo.root, 'commit', '-m', 'main diverged')
    const divRes = await mergeFastForward(repo, { targetRef: ref3, baseRef: 'main', tipSha: tip3 })
    assert.equal(divRes.ok, false)
    assert.equal(divRes.fallbackEligible, true)
    assert.match(divRes.reason, /无法快进合并/)
    assert.equal(await git.localRefExists(repo, ref3), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('createDraftPr uses pure git push options for GitLab (no extra CLI) and gh CLI for GitHub', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-delivery-pr-'))
  try {
    const bare = join(base, 'remote.git')
    const capture = join(base, 'push-options.txt')
    await initBareRemote(bare, { withGitLabHook: true, captureFile: capture })
    const repo = await initRepo(join(base, 'repo'))
    await runGit(repo.root, 'remote', 'add', 'origin', bare)
    await runGit(repo.root, 'push', '-u', 'origin', 'main')

    const baseSha = await git.resolveRef(repo, 'main')
    const targetRef = 'refs/heads/integration/gl-run'
    await git.initIntegration(repo, targetRef, 'main')
    const wt = join(base, 'wt')
    await runGit(repo.root, 'worktree', 'add', '--detach', wt, baseSha)
    await writeFile(join(wt, 'gl.txt'), 'gitlab\n')
    await runGit(wt, 'add', 'gl.txt')
    await runGit(wt, 'commit', '-m', 'gitlab change')
    const tipSha = await runGit(wt, 'rev-parse', 'HEAD')
    await runGit(repo.root, 'worktree', 'remove', '--', wt)
    await runGit(repo.root, 'update-ref', targetRef, tipSha, baseSha)

    // 1. GitLab mode (pure git push options, zero extra CLI calls)
    let ghCalled = false
    const glRes = await createDraftPr(repo, {
      targetRef,
      baseRef: 'main',
      tipSha,
      runId: 'gl-run',
      specId: 'lan-feature',
      tickets: [{ id: 'T1', title: 'Build feature', status: 'INTEGRATED' }],
      prProvider: 'auto',
      gh: async () => { ghCalled = true; return [] },
      ghText: async () => { ghCalled = true; return '' },
    })
    assert.equal(ghCalled, false)
    assert.equal(glRes.ok, true)
    assert.equal(glRes.provider, 'gitlab')
    assert.equal(glRes.draft, true)
    assert.equal(glRes.url, 'http://192.168.1.50:8080/corp/app/-/merge_requests/17')
    assert.equal(glRes.number, 17)
    const opts = await readFile(capture, 'utf8')
    assert.match(opts, /OPT_0=merge_request\.create/)
    assert.match(opts, /OPT_1=merge_request\.draft/)
    assert.match(opts, /OPT_2=merge_request\.target=main/)
    assert.match(opts, /OPT_3=merge_request\.title=Draft: DAG\(gl-run\): lan-feature/)
    assert.match(opts, /OPT_4=merge_request\.description=/)

    // 2. GitHub mode (explicit prProvider='github' with mocked gh CLI)
    const ghCalls = []
    const ghRes = await createDraftPr(repo, {
      targetRef,
      baseRef: 'main',
      tipSha,
      runId: 'gl-run',
      specId: 'lan-feature',
      tickets: [{ id: 'T1', title: 'Build feature', status: 'INTEGRATED' }],
      prProvider: 'github',
      gh: async (_cwd, args) => {
        ghCalls.push(['json', args])
        return []
      },
      ghText: async (_cwd, args) => {
        ghCalls.push(['text', args])
        return 'https://github.com/org/repo/pull/88\n'
      },
    })
    assert.equal(ghRes.ok, true)
    assert.equal(ghRes.provider, 'github')
    assert.equal(ghRes.url, 'https://github.com/org/repo/pull/88')
    assert.equal(ghRes.number, 88)
    assert.equal(ghRes.draft, true)
    assert.equal(ghCalls[1][0], 'text')
    assert.ok(ghCalls[1][1].includes('--draft'))
    assert.ok(ghCalls[1][1].includes('--base'))
    assert.ok(ghCalls[1][1].includes('main'))

    // 3. GitHub mode reuses an existing open PR instead of duplicating
    const reuseRes = await createDraftPr(repo, {
      targetRef,
      baseRef: 'main',
      tipSha,
      runId: 'gl-run',
      specId: 'lan-feature',
      prProvider: 'github',
      gh: async () => [{
        url: 'https://github.com/org/repo/pull/88',
        number: 88,
        isDraft: true,
        baseRefName: 'main',
        headRefName: 'integration/gl-run',
        headRefOid: tipSha,
        isCrossRepository: false,
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'org' },
      }],
      ghText: async () => { throw new Error('should not call pr create when open PR exists') },
    })
    assert.equal(reuseRes.ok, true)
    assert.equal(reuseRes.reused, true)
    assert.equal(reuseRes.number, 88)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('Coordinator auto merge-ff merges, deletes integration branch, stays trusted on reload, and refuses dag_add', { timeout: 120_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-coord-merge-'))
  let coordinator, reloaded
  try {
    const repo = await initRepo(join(base, 'repo'))
    const notices = []
    coordinator = new Coordinator({
      requireApproval: false,
      autoCleanup: true,
      onCompleteDelivery: 'merge-ff',
      notify: async (n) => { notices.push(n); return true },
      launch: async ({ cwd, childId, runId, ticketId, attempt }) => ({
        childId,
        result: (async () => {
          await writeFile(join(cwd, 'delivered.txt'), ticketId + '\n')
          await runGit(cwd, 'add', 'delivered.txt')
          await runGit(
            cwd,
            'commit',
            '-m',
            'implement ' + ticketId,
            '-m',
            `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
          )
          return { ok: true, detail: 'done\nDAG-Outcome: done' }
        })(),
        dispose: async () => {},
      }),
    })
    const manifest = {
      spec_id: 'auto-merge-spec',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'unit test' },
      tickets: [{ id: 'T1', title: 'Write delivered file', prompt: 'write file', files: ['delivered.txt'] }],
    }
    await coordinator.start({ cwd: repo.root, parentId: 'cap-1', runId: 'auto-merge-1', manifest })
    const [file] = coordinator.runs.keys()
    let lastStatus
    const done = await waitFor(async () => {
      lastStatus = coordinator.peek(file)
      return lastStatus?.delivery?.status === 'merged' ? lastStatus : null
    }).catch((err) => {
      throw new Error(err.message + ': ' + JSON.stringify({
        complete: lastStatus?.complete,
        mode: lastStatus?.mode,
        diagnostic: lastStatus?.diagnostic,
        delivery: lastStatus?.delivery,
        deliveryConfig: lastStatus?.deliveryConfig,
        deliveryPending: lastStatus?.deliveryPending,
        tickets: lastStatus?.tickets?.map((t) => ({ id: t.id, status: t.status, message: t.message, cleanup: t.cleanup })),
      }))
    })
    assert.equal(done.complete, true)
    assert.equal(done.delivery.status, 'merged')
    assert.equal(done.delivery.targetBranch, 'main')
    assert.equal(done.delivery.branchDeleted, true)
    assert.equal(done.delivery.automatic, true)
    assert.equal(await git.localRefExists(repo, 'refs/heads/integration/auto-merge-1'), false)
    assert.equal(await git.resolveRef(repo, 'main'), done.verifiedSha)
    assert.equal(await readFile(join(repo.root, 'delivered.txt'), 'utf8'), 'T1\n')
    assert.ok(notices.some((n) => n.text.includes('已快进合并到 main')))

    // deliveryCurrent stays true and dag_add is refused after merge
    assert.equal(await coordinator.deliveryCurrent(file, done.verifiedSha), true)
    await assert.rejects(
      () => coordinator.add({ cwd: repo.root, parentId: 'cap-1', runId: 'auto-merge-1', tickets: [{ id: 'T2', title: 'Late', prompt: 'late' }] }),
      /already been merged/,
    )
    await coordinator.close()
    coordinator = null

    // Reloading in a fresh Coordinator must NOT halt because integration branch was deleted
    reloaded = new Coordinator({
      requireApproval: false,
      launch: async () => { throw new Error('unexpected launch') },
    })
    const statusAfterRestart = await reloaded.status({ cwd: repo.root, parentId: 'cap-1', runId: 'auto-merge-1' })
    assert.equal(statusAfterRestart.halted, false)
    assert.equal(statusAfterRestart.complete, true)
    assert.equal(statusAfterRestart.delivery?.status, 'merged')
  } finally {
    await coordinator?.close()
    await reloaded?.close()
    await rm(base, { recursive: true, force: true })
  }
})

test('Coordinator auto merge-ff falls back to Draft MR when main diverged, and Plan Review can override deliveryMode', { timeout: 120_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-coord-fallback-'))
  let coordinator
  try {
    const repo = await initRepo(join(base, 'repo'))
    const notices = []
    const prCalls = []
    coordinator = new Coordinator({
      requireApproval: true,
      autoCleanup: true,
      onCompleteDelivery: 'manual',
      prProvider: 'gitlab',
      notify: async (n) => { notices.push(n); return true },
      deliverer: {
        mergeFastForward,
        createDraftPr: async (_repo, args) => {
          prCalls.push(args)
          return {
            ok: true,
            provider: 'gitlab',
            branch: args.targetRef.replace(/^refs\/heads\//, ''),
            remote: 'origin',
            targetBranch: 'main',
            url: 'http://192.168.1.50/corp/app/-/merge_requests/99',
            number: 99,
            draft: true,
          }
        },
      },
      launch: async ({ cwd, childId, runId, ticketId, attempt }) => ({
        childId,
        result: (async () => {
          await writeFile(join(cwd, 'from-ticket.txt'), ticketId + '\n')
          await runGit(cwd, 'add', 'from-ticket.txt')
          await runGit(
            cwd,
            'commit',
            '-m',
            'ticket commit',
            '-m',
            `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
          )
          return { ok: true, detail: 'done\nDAG-Outcome: done' }
        })(),
        dispose: async () => {},
      }),
    })
    const manifest = {
      spec_id: 'fallback-spec',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'unit test' },
      tickets: [{ id: 'T1', title: 'Write file', prompt: 'write file', files: ['from-ticket.txt'] }],
    }
    const staged = await coordinator.start({ cwd: repo.root, parentId: 'cap-2', runId: 'fallback-1', manifest })
    assert.equal(staged.mode, 'staged')
    assert.equal(staged.deliveryConfig.mode, 'manual')

    // Advance main so fast-forward will fail
    await writeFile(join(repo.root, 'main-advance.txt'), 'concurrent session\n')
    await runGit(repo.root, 'add', 'main-advance.txt')
    await runGit(repo.root, 'commit', '-m', 'main advanced')

    // User overrides deliveryMode to merge-ff in Plan Review
    const [file] = coordinator.runs.keys()
    await coordinator.approve(file, [{ id: 'T1', agent: '' }], {
      revision: staged.revision,
      deliveryMode: 'merge-ff',
    })

    let lastStatus
    const done = await waitFor(async () => {
      lastStatus = coordinator.peek(file)
      return lastStatus?.delivery?.status === 'pr_created' ? lastStatus : null
    }).catch((err) => {
      throw new Error(err.message + ': ' + JSON.stringify({
        complete: lastStatus?.complete,
        mode: lastStatus?.mode,
        diagnostic: lastStatus?.diagnostic,
        delivery: lastStatus?.delivery,
        deliveryConfig: lastStatus?.deliveryConfig,
        deliveryPending: lastStatus?.deliveryPending,
        tickets: lastStatus?.tickets?.map((t) => ({ id: t.id, status: t.status, message: t.message, cleanup: t.cleanup })),
      }))
    })
    assert.equal(done.deliveryConfig.mode, 'merge-ff')
    assert.equal(done.delivery.status, 'pr_created')
    assert.equal(done.delivery.provider, 'gitlab')
    assert.equal(done.delivery.url, 'http://192.168.1.50/corp/app/-/merge_requests/99')
    assert.equal(done.delivery.number, 99)
    assert.equal(done.delivery.fallbackFrom, 'merge-ff')
    assert.match(done.delivery.fallbackReason, /无法快进合并/)
    assert.equal(prCalls.length, 1)
    assert.ok(notices.some((n) => n.text.includes('GitLab Draft MR') && n.text.includes('自动降级')))

    // Cold ledger read exposes the same deliveryConfig and delivery state
    const cold = readLedger(file, { runId: 'fallback-1', parentId: 'cap-2' }, true, 16)
    assert.equal(cold.deliveryConfig.mode, 'merge-ff')
    assert.equal(cold.delivery.status, 'pr_created')
    assert.equal(cold.delivery.number, 99)
    assert.equal(cold.hasChanges, true)
  } finally {
    await coordinator?.close()
    await rm(base, { recursive: true, force: true })
  }
})

test('Dashboard approval route accepts deliveryMode and handles manual deliver_merge / deliver_pr actions', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-dash-deliver-'))
  try {
    const repo = await initRepo(join(base, 'repo'))
    const catalog = new RunCatalog(join(base, 'profile'))
    const delivered = []
    const approved = []
    const file = join(base, 'state.sqlite')
    const store = new RunStore(file)
    const manifest = normalizeManifest(
      {
        spec_id: 'dash-test',
        base_ref: 'main',
        tickets: [{ id: 'T1', title: 'One', prompt: 'one' }],
      },
      {},
      {},
    )
    const meta = store.init({
      runId: 'dash-1',
      repo,
      ref: 'refs/heads/integration/dash-1',
      baseSha: 'a'.repeat(40),
      manifest,
      parentId: 'cap-3',
      policyHash: 'p',
      mode: 'staged',
    })
    catalog.remember(file, meta, Date.now())
    store.close()
    const [entry] = catalog.entries()

    let handler
    const ctx = {
      connection: { fetch: { register: (def) => (handler = def.fetch) } },
    }
    const fakeCoordinator = {
      runs: new Map([[file, {}]]),
      approve: async (_f, _c, opts) => { approved.push(opts); return { ok: true, ...opts } },
      deliver: async (_f, action, opts) => { delivered.push({ action, ...opts }); return { ok: true, action } },
    }
    mountApproval(ctx, catalog, fakeCoordinator)

    const post = (body) =>
      handler(
        new Request('http://127.0.0.1/api/agent-teams.approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
          body: JSON.stringify(body),
        }),
      )

    // Invalid deliveryMode rejected with 400
    assert.equal(
      (await post({ key: entry.key, action: 'approve', choices: [], deliveryMode: 'bogus' })).status,
      400,
    )
    // Valid deliveryMode forwarded
    const okApprove = await post({ key: entry.key, action: 'approve', choices: [], deliveryMode: 'pr', revision: 'rev-1' })
    assert.equal(okApprove.status, 200)
    assert.equal(approved[0].deliveryMode, 'pr')

    // deliver_merge requires valid tipSha
    assert.equal((await post({ key: entry.key, action: 'deliver_merge' })).status, 400)
    assert.equal((await post({ key: entry.key, action: 'deliver_merge', tipSha: 'not-a-sha' })).status, 400)

    const sha = 'b'.repeat(40)
    assert.equal((await post({ key: entry.key, action: 'deliver_merge', tipSha: sha })).status, 200)
    assert.equal((await post({ key: entry.key, action: 'deliver_pr', tipSha: sha })).status, 200)
    assert.deepEqual(delivered, [
      { action: 'merge-ff', tipSha: sha },
      { action: 'pr', tipSha: sha },
    ])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('Client UI renders delivery settings, PlanReview selector, and completed DeliveryCard actions/status', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  let definition
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    Date,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortController,
    URLSearchParams,
    fetch: () => new Promise(() => {}),
  })
  const render = (node) => {
    if (!node || typeof node !== 'object') return node == null || typeof node === 'boolean' ? null : String(node)
    if (typeof node.type === 'function') return render(node.type(node.props))
    return { ...node, children: node.children.map(render).filter((c) => c !== null) }
  }
  const textOf = (n) => (typeof n === 'string' ? n : n.children.map(textOf).join(''))
  const find = (n, fn) => {
    if (!n || typeof n === 'string') return null
    if (fn(n)) return n
    for (const c of n.children) {
      const hit = find(c, fn)
      if (hit) return hit
    }
    return null
  }
  const mountWith = (seeds) => {
    const q = [...seeds]
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (init) => [q.length ? q.shift() : typeof init === 'function' ? init() : init, () => {}],
      useRef: (current) => ({ current }),
      useEffect: () => {},
    }
    const slots = new Map()
    definition.factory(() => react).apply({
      effect: (fn) => fn(),
      slots: { inject: (_, fn) => fn(), register: (m, c) => slots.set(m.name, c) },
      inject: (names, fn) => {
        if (names.includes('sidebarRight')) {
          fn({ effect: (f) => f(), slots: { inject: (_, f) => f(), register: (m, c) => slots.set(m.name, c) }, sidebarRightTabs: { register: () => {} } })
        }
      },
    })
    return slots
  }

  // 1. Settings page exposes onCompleteDelivery and prProvider selects
  const settingsSlots = mountWith([])
  const settingsEl = render(
    settingsSlots.get('plugins.row.config')({
      form: {
        state: {
          status: 'ready',
          value: { onCompleteDelivery: 'merge-ff', prProvider: 'gitlab' },
          revision: 1,
          writable: true,
        },
        mutate: async () => true,
      },
    }),
  )
  assert.ok(find(settingsEl, (n) => n.type === 'select' && n.props['aria-label'] === '完成后自动交付' && n.props.value === 'merge-ff'))
  assert.ok(find(settingsEl, (n) => n.type === 'select' && n.props['aria-label'] === 'PR / MR 托管平台' && n.props.value === 'gitlab'))

  // 2. Completed run renders DeliveryCard with merge + Draft PR buttons and fallback MR link
  const sha = 'c'.repeat(40)
  const completedRun = {
    key: 'a'.repeat(64),
    runId: 'r-ui',
    parentId: 'cap-ui',
    mode: 'active',
    complete: true,
    attached: true,
    baseRef: 'main',
    hasChanges: true,
    integrationRef: 'refs/heads/integration/r-ui',
    verifiedSha: sha,
    counts: { INTEGRATED: 1 },
    total: 1,
    deliveryConfig: { mode: 'merge-ff', prProvider: 'auto' },
    delivery: {
      status: 'pr_created',
      provider: 'gitlab',
      url: 'http://192.168.1.50/corp/app/-/merge_requests/55',
      number: 55,
      draft: true,
      fallbackFrom: 'merge-ff',
      fallbackReason: '目标分支 main 已有新提交，无法快进合并（non-ff）',
    },
    presets: [],
    tickets: [{ id: 'T1', title: 'Task', status: 'INTEGRATED', dependsOn: [], verify: [], files: [], attempt: 1 }],
  }
  const boardSlots = mountWith([
    { runs: [completedRun], selected: completedRun },
    completedRun.key,
    '',
    null,
  ])
  const boardEl = render(boardSlots.get('sidebar.right.pane.tab')({ sessionId: 'cap-ui', useTabInfo: () => ({}) }))
  assert.ok(find(boardEl, (n) => n.props['data-dag-delivery-pill'] === '' && textOf(n) === 'Draft MR !55'))
  assert.ok(find(boardEl, (n) => n.props['data-dag-pr-url'] === '' && n.props.href === 'http://192.168.1.50/corp/app/-/merge_requests/55'))
  assert.ok(find(boardEl, (n) => n.props['data-dag-delivery-fallback'] === '' && textOf(n).includes('自动降级')))
  assert.ok(find(boardEl, (n) => n.props['data-dag-deliver-merge'] === ''))
  assert.ok(find(boardEl, (n) => n.props['data-dag-deliver-pr'] === ''))

  // 3. Staged run renders per-run delivery selector in PlanReview
  const stagedRun = {
    ...completedRun,
    mode: 'staged',
    complete: false,
    delivery: null,
    deliveryConfig: { mode: 'pr', prProvider: 'auto' },
    revision: 'rev-ui',
    checks: {},
    planChecks: [],
    tickets: [{ id: 'T1', title: 'Task', status: 'PENDING', dependsOn: [], verify: [], files: [], attempt: 0 }],
  }
  const stagedSlots = mountWith([
    { runs: [stagedRun], selected: stagedRun },
    stagedRun.key,
    '',
    null,
  ])
  const stagedEl = render(stagedSlots.get('sidebar.right.pane.tab')({ sessionId: 'cap-ui', useTabInfo: () => ({}) }))
  assert.ok(find(stagedEl, (n) => n.type === 'select' && n.props['aria-label'] === '本轮完成后交付方式' && n.props.value === 'pr'))
})
