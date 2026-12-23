import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { createDraftPr, mergeFastForward, parseGitLabMrOutput } from '../src/delivery.mjs'
import * as git from '../src/git.mjs'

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
  await runGit(dir, 'branch', 'release')
  return git.repoInfo(dir)
}

async function addIntegrationCommit(repo, base, ref, file = 'feature.txt', content = 'hello\n') {
  const baseSha = await git.resolveRef(repo, 'main')
  await git.initIntegration(repo, ref, 'main')
  const wt = join(base, 'wt-' + Math.random().toString(16).slice(2, 8))
  await runGit(repo.root, 'worktree', 'add', '--detach', wt, baseSha)
  await writeFile(join(wt, file), content)
  await runGit(wt, 'add', file)
  await runGit(wt, 'commit', '-m', 'add ' + file)
  const tipSha = await runGit(wt, 'rev-parse', 'HEAD')
  await runGit(repo.root, 'worktree', 'remove', '--', wt)
  await runGit(repo.root, 'update-ref', ref, tipSha, baseSha)
  return { baseSha, tipSha }
}

async function initBareRemote(dir, { hookScript = null, advertisePushOptions = true } = {}) {
  await mkdir(dir, { recursive: true })
  await runGit(dir, 'init', '--bare', '-b', 'main')
  await runGit(dir, 'config', 'receive.advertisePushOptions', advertisePushOptions ? 'true' : 'false')
  if (hookScript !== null) {
    await mkdir(join(dir, 'hooks'), { recursive: true })
    const hookPath = join(dir, 'hooks', 'post-receive')
    await writeFile(hookPath, hookScript, 'utf8')
    await chmod(hookPath, 0o755)
  }
}

async function attachGitHubStubRemote(repo, bareDir, remoteUrl = 'https://github.com/org/repo.git') {
  await runGit(repo.root, 'remote', 'add', 'origin', remoteUrl)
  await runGit(repo.root, 'config', 'url.' + bareDir + '.pushInsteadOf', remoteUrl)
  await runGit(repo.root, 'push', 'origin', 'main')
}

async function coordinatorFixture(t, { deliverer, onCompleteDelivery = 'manual', prProvider = 'auto', remoteDir = null, remoteUrl = null } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-f09-f10-coord-'))
  const cwd = join(base, 'repo')
  let coordinator
  t.after(async () => {
    await coordinator?.close()
    await rm(base, { recursive: true, force: true })
  })
  const repo = await initRepo(cwd)
  if (remoteDir) {
    if (remoteUrl) {
      await attachGitHubStubRemote(repo, remoteDir, remoteUrl)
    } else {
      await runGit(cwd, 'remote', 'add', 'origin', remoteDir)
      await runGit(cwd, 'push', 'origin', 'main')
    }
  }
  const notices = []
  const query = { cwd, parentId: 'cap-f09', runId: 'run-f09' }
  const manifest = {
    spec_id: 'f09-f10-spec',
    base_ref: 'main',
    finalVerification: { mode: 'skip', reason: 'unit test' },
    tickets: [{ id: 'T1', title: 'Write change', prompt: 'write', files: ['change.txt'] }],
  }
  const open = () =>
    new Coordinator({
      requireApproval: false,
      autoCleanup: false,
      onCompleteDelivery,
      prProvider,
      deliverer,
      notify: async (n) => {
        notices.push(n)
        return true
      },
      launch: async ({ cwd: wCwd, childId, runId, ticketId, attempt }) => ({
        childId,
        result: (async () => {
          await writeFile(join(wCwd, 'change.txt'), ticketId + '\n')
          await runGit(wCwd, 'add', 'change.txt')
          await runGit(
            wCwd,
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
  coordinator = open()
  await coordinator.start({ ...query, manifest })
  const [file] = coordinator.runs.keys()
  const peek = () => coordinator.peek(file)
  await t.waitFor(() => assert.equal(peek()?.complete, true), { timeout: 30_000 })
  const tip = peek().verifiedSha
  return {
    base,
    cwd,
    repo,
    file,
    tip,
    notices,
    peek,
    events: () => coordinator.runs.get(file).db.events(),
    deliver: (action) => coordinator.deliver(file, action, { tipSha: tip }),
    status: () => coordinator.status(query),
    async reopen() {
      await coordinator.close()
      coordinator = open()
      return coordinator.status(query)
    },
  }
}

test('F09: GitHub PR reuse rejects wrong target branch, fork/cross-repo PRs, and missing slot fields, creating a new Draft PR', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-f09-gh-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const bare = join(base, 'remote.git')
  await initBareRemote(bare)
  const repo = await initRepo(join(base, 'repo'))
  await attachGitHubStubRemote(repo, bare, 'https://github.com/org/repo.git')
  const targetRef = 'refs/heads/integration/gh-id'
  const branch = 'integration/gh-id'
  const { tipSha } = await addIntegrationCommit(repo, base, targetRef)

  const cases = [
    {
      name: 'wrong target branch',
      list: [{
        url: 'https://github.com/org/repo/pull/10',
        number: 10,
        isDraft: true,
        baseRefName: 'release',
        headRefName: branch,
        headRefOid: tipSha,
        isCrossRepository: false,
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'org' },
      }],
    },
    {
      name: 'same branch name from fork',
      list: [{
        url: 'https://github.com/org/repo/pull/11',
        number: 11,
        isDraft: true,
        baseRefName: 'main',
        headRefName: branch,
        headRefOid: tipSha,
        isCrossRepository: true,
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'forker' },
      }],
    },
    {
      name: 'deleted fork with null headRepository',
      list: [{
        url: 'https://github.com/org/repo/pull/12',
        number: 12,
        isDraft: true,
        baseRefName: 'main',
        headRefName: branch,
        headRefOid: tipSha,
        isCrossRepository: true,
        headRepository: null,
        headRepositoryOwner: null,
      }],
    },
    {
      name: 'different repository altogether',
      list: [{
        url: 'https://github.com/other/repo/pull/13',
        number: 13,
        isDraft: true,
        baseRefName: 'main',
        headRefName: branch,
        headRefOid: tipSha,
        isCrossRepository: false,
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'other' },
      }],
    },
    {
      name: 'missing identity fields',
      list: [{ url: 'https://github.com/org/repo/pull/14', number: 14, isDraft: true }],
    },
  ]

  for (const c of cases) {
    const listArgs = []
    let createCalls = 0
    const res = await createDraftPr(repo, {
      targetRef,
      baseRef: 'main',
      tipSha,
      runId: 'gh-id',
      specId: 'spec',
      prProvider: 'auto',
      gh: async (_cwd, args) => {
        listArgs.push(args)
        return c.list
      },
      ghText: async (_cwd, args) => {
        createCalls++
        assert.equal(args[0], 'pr')
        assert.equal(args[1], 'create')
        return 'https://github.com/org/repo/pull/200\n'
      },
    })
    assert.equal(res.ok, true, c.name)
    assert.equal(res.reused, undefined, c.name)
    assert.equal(res.number, 200, c.name)
    assert.equal(res.draft, true, c.name)
    assert.equal(createCalls, 1, c.name)
    assert.ok(listArgs[0].includes('--base'), c.name + ': passes --base')
    assert.ok(listArgs[0].includes('main'), c.name + ': passes targetBranch')
    const limitIdx = listArgs[0].indexOf('--limit')
    assert.ok(limitIdx >= 0 && Number(listArgs[0][limitIdx + 1]) > 1, c.name + ': --limit > 1')
  }
  assert.equal(await runGit(bare, 'rev-parse', targetRef), tipSha)
})

test('F09: GitHub PR reuse rejects old SHA, missing verification fields, and ambiguous duplicates on same slot', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-f09-conflict-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const bare = join(base, 'remote.git')
  await initBareRemote(bare)
  const repo = await initRepo(join(base, 'repo'))
  await attachGitHubStubRemote(repo, bare, 'https://github.com/org/repo.git')
  const targetRef = 'refs/heads/integration/gh-sha'
  const branch = 'integration/gh-sha'
  const { baseSha, tipSha } = await addIntegrationCommit(repo, base, targetRef)

  const matchingPr = {
    url: 'https://github.com/org/repo/pull/30',
    number: 30,
    isDraft: false,
    baseRefName: 'main',
    headRefName: branch,
    headRefOid: tipSha,
    isCrossRepository: false,
    headRepository: { name: 'repo' },
    headRepositoryOwner: { login: 'org' },
  }

  // 1. Old SHA on same (base, headRepo, headRef) must NOT be reused and must fail clearly
  let createCalled = false
  const staleRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-sha',
    specId: 'spec',
    prProvider: 'github',
    gh: async () => [{ ...matchingPr, headRefOid: baseSha }],
    ghText: async () => {
      createCalled = true
      return 'https://github.com/org/repo/pull/999\n'
    },
  })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.pushed, true)
  assert.equal(createCalled, false)
  assert.match(staleRes.error, new RegExp(baseSha.slice(0, 12)))
  assert.match(staleRes.error, new RegExp(tipSha.slice(0, 12)))

  // 2. Missing isDraft or missing headRefOid on same slot must NOT be reused or assumed draft
  for (const omit of ['isDraft', 'headRefOid', 'isCrossRepository']) {
    const partial = { ...matchingPr }
    delete partial[omit]
    const res = await createDraftPr(repo, {
      targetRef,
      baseRef: 'main',
      tipSha,
      runId: 'gh-sha',
      specId: 'spec',
      prProvider: 'github',
      gh: async () => [partial],
      ghText: async () => {
        throw new Error('should not call pr create for unverified same-slot PR')
      },
    })
    assert.equal(res.ok, false, 'missing ' + omit)
    assert.equal(res.pushed, true, 'missing ' + omit)
  }

  // 3. Multiple distinct matching PRs -> ambiguous failure
  const dupRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-sha',
    specId: 'spec',
    prProvider: 'github',
    gh: async () => [matchingPr, { ...matchingPr, url: 'https://github.com/org/repo/pull/31', number: 31 }],
    ghText: async () => {
      throw new Error('should not create when multiple open PRs match')
    },
  })
  assert.equal(dupRes.ok, false)
  assert.match(dupRes.error, /多个/)

  // 4. Multiple PRs where only ONE matches (non-draft) -> picks the matching PR and preserves draft: false
  const multiRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-sha',
    specId: 'spec',
    prProvider: 'github',
    gh: async () => [
      { ...matchingPr, url: 'https://github.com/org/repo/pull/21', number: 21, baseRefName: 'release' },
      { ...matchingPr, url: 'https://github.com/org/repo/pull/22', number: 22, isCrossRepository: true, headRepositoryOwner: { login: 'other' } },
      { url: 'https://github.com/org/repo/pull/23', number: 23 },
      matchingPr,
    ],
    ghText: async () => {
      throw new Error('should reuse exact match')
    },
  })
  assert.equal(multiRes.ok, true)
  assert.equal(multiRes.reused, true)
  assert.equal(multiRes.number, 30)
  assert.equal(multiRes.draft, false)
})

test('F09: Coordinator records and notifies reused non-draft GitHub PR as ready PR (never Draft)', async (t) => {
  const bare = await mkdtemp(join(tmpdir(), 'dsh-f09-coord-bare-'))
  t.after(() => rm(bare, { recursive: true, force: true }))
  await initBareRemote(bare)

  const f = await coordinatorFixture(t, {
    onCompleteDelivery: 'pr',
    prProvider: 'github',
    remoteDir: bare,
    remoteUrl: 'https://github.com/org/repo.git',
    deliverer: {
      mergeFastForward,
      createDraftPr: (repo, args) =>
        createDraftPr(repo, {
          ...args,
          gh: async () => [{
            url: 'https://github.com/org/repo/pull/77',
            number: 77,
            isDraft: false,
            baseRefName: 'main',
            headRefName: args.targetRef.replace(/^refs\/heads\//, ''),
            headRefOid: args.tipSha,
            isCrossRepository: false,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }],
          ghText: async () => {
            throw new Error('should reuse matching non-draft PR')
          },
        }),
    },
  })

  await t.waitFor(() => assert.equal(f.peek().delivery?.status, 'pr_created'), { timeout: 30_000 })
  const snap = f.peek()
  assert.equal(snap.delivery.provider, 'github')
  assert.equal(snap.delivery.number, 77)
  assert.equal(snap.delivery.draft, false)
  assert.equal(snap.delivery.reused, true)
  const ev = f.events().find((e) => e.type === 'delivery_pr_created')
  assert.ok(ev)
  assert.ok(!/Draft/i.test(ev.message), 'event message must not claim Draft: ' + ev.message)
  const notice = f.notices.find((n) => n.text.includes('https://github.com/org/repo/pull/77'))
  assert.ok(notice, 'expected delivery notice with PR URL')
  assert.ok(!/Draft/i.test(notice.text), 'notice must not report formal PR as Draft: ' + notice.text)
  assert.match(notice.text, /已推送并复用 GitHub PR/)
})

test('F10: GitLab distinguishes push success from confirmed MR creation across silent push, new-MR hint, confirmed MR, repeat push, and push error', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-f10-gl-'))
  t.after(() => rm(base, { recursive: true, force: true }))

  // 1. Silent bare remote (push succeeds, no MR banner) -> unconfirmed, NOT ok:true
  const silentBare = join(base, 'silent.git')
  await initBareRemote(silentBare)
  const repo1 = await initRepo(join(base, 'repo1'))
  await runGit(repo1.root, 'remote', 'add', 'origin', silentBare)
  await runGit(repo1.root, 'push', 'origin', 'main')
  const ref1 = 'refs/heads/integration/gl-silent'
  const { tipSha: sha1 } = await addIntegrationCommit(repo1, base, ref1)

  const silentRes = await createDraftPr(repo1, {
    targetRef: ref1,
    baseRef: 'main',
    tipSha: sha1,
    runId: 'gl-silent',
    specId: 'spec',
    prProvider: 'gitlab',
  })
  assert.equal(silentRes.ok, false)
  assert.equal(silentRes.pushed, true)
  assert.equal(silentRes.mrConfirmed, false)
  assert.equal(silentRes.reason, 'mr_unconfirmed')
  assert.equal(silentRes.url, null)
  assert.equal(silentRes.number, null)
  assert.equal(silentRes.branch, 'integration/gl-silent')
  assert.equal(silentRes.targetBranch, 'main')
  assert.equal(await runGit(silentBare, 'rev-parse', ref1), sha1)

  // 2. Remote echoing only "To create a merge request, visit .../merge_requests/new?..." -> unconfirmed
  const hintBare = join(base, 'hint.git')
  await initBareRemote(hintBare, {
    hookScript: [
      '#!/bin/sh',
      'echo "To create a merge request for branch, visit:" >&2',
      'echo "  http://192.168.1.50/corp/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=integration%2Fgl-hint" >&2',
      'exit 0',
      '',
    ].join('\n'),
  })
  const repo2 = await initRepo(join(base, 'repo2'))
  await runGit(repo2.root, 'remote', 'add', 'origin', hintBare)
  await runGit(repo2.root, 'push', 'origin', 'main')
  const ref2 = 'refs/heads/integration/gl-hint'
  const { tipSha: sha2 } = await addIntegrationCommit(repo2, base, ref2)
  const hintRes = await createDraftPr(repo2, {
    targetRef: ref2,
    baseRef: 'main',
    tipSha: sha2,
    runId: 'gl-hint',
    specId: 'spec',
    prProvider: 'gitlab',
  })
  assert.equal(hintRes.ok, false)
  assert.equal(hintRes.pushed, true)
  assert.equal(hintRes.mrConfirmed, false)
  assert.equal(hintRes.reason, 'mr_unconfirmed')

  // 3. Confirmed GitLab MR creation followed by repeat push (Everything up-to-date)
  const countFile = join(base, 'hook-count.txt')
  const okBare = join(base, 'ok.git')
  await initBareRemote(okBare, {
    hookScript: [
      '#!/bin/sh',
      `echo x >> "${countFile.replace(/\\/g, '/')}"`,
      'echo "View merge request for branch:" >&2',
      'echo "  http://192.168.1.50:8080/corp/app/-/merge_requests/42" >&2',
      'exit 0',
      '',
    ].join('\n'),
  })
  const repo3 = await initRepo(join(base, 'repo3'))
  await runGit(repo3.root, 'remote', 'add', 'origin', okBare)
  await runGit(repo3.root, 'push', 'origin', 'main')
  const ref3 = 'refs/heads/integration/gl-ok'
  const { tipSha: sha3 } = await addIntegrationCommit(repo3, base, ref3)

  const okRes = await createDraftPr(repo3, {
    targetRef: ref3,
    baseRef: 'main',
    tipSha: sha3,
    runId: 'gl-ok',
    specId: 'spec',
    prProvider: 'gitlab',
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.pushed, true)
  assert.equal(okRes.mrConfirmed, true)
  assert.equal(okRes.url, 'http://192.168.1.50:8080/corp/app/-/merge_requests/42')
  assert.equal(okRes.number, 42)
  assert.equal(okRes.draft, true)

  // Repeat push of the exact same SHA -> Everything up-to-date -> NOT reported as newly created, hook not re-run
  const repeatRes = await createDraftPr(repo3, {
    targetRef: ref3,
    baseRef: 'main',
    tipSha: sha3,
    runId: 'gl-ok',
    specId: 'spec',
    prProvider: 'gitlab',
  })
  assert.equal(repeatRes.ok, false)
  assert.equal(repeatRes.pushed, true)
  assert.equal(repeatRes.mrConfirmed, false)
  assert.equal(repeatRes.upToDate, true)
  assert.equal(repeatRes.reason, 'mr_unconfirmed')
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 2) // 1 for main + 1 for integration branch

  // 4. Push failure (push options unsupported) -> pushed: false, mrConfirmed: false
  const noOptBare = join(base, 'no-opt.git')
  await initBareRemote(noOptBare, { advertisePushOptions: false })
  const repo4 = await initRepo(join(base, 'repo4'))
  await runGit(repo4.root, 'remote', 'add', 'origin', noOptBare)
  await runGit(repo4.root, 'push', 'origin', 'main')
  const ref4 = 'refs/heads/integration/gl-fail'
  const { tipSha: sha4 } = await addIntegrationCommit(repo4, base, ref4)
  const failRes = await createDraftPr(repo4, {
    targetRef: ref4,
    baseRef: 'main',
    tipSha: sha4,
    runId: 'gl-fail',
    specId: 'spec',
    prProvider: 'gitlab',
  })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.pushed, false)
  assert.equal(failRes.mrConfirmed, false)
  assert.match(failRes.error, /不支持 Git push options/)

  // Guard parseGitLabMrOutput against MR IID 0 and trailing path/word chars
  assert.deepEqual(parseGitLabMrOutput('http://192.168.1.50/a/b/-/merge_requests/0\n'), { url: null, number: null })
  assert.deepEqual(parseGitLabMrOutput('http://192.168.1.50/a/b/-/merge_requests/12/diffs\n'), { url: null, number: null })
})

test('F10: Coordinator does not record pr_created or auto-retry loop when GitLab MR is unconfirmed, and preserves safe retry and merged guard', async (t) => {
  const bare = await mkdtemp(join(tmpdir(), 'dsh-f10-coord-bare-'))
  t.after(() => rm(bare, { recursive: true, force: true }))
  await initBareRemote(bare) // silent remote: accepts push, prints no MR URL

  let attempts = 0
  const f = await coordinatorFixture(t, {
    onCompleteDelivery: 'pr',
    prProvider: 'gitlab',
    remoteDir: bare,
    deliverer: {
      mergeFastForward,
      createDraftPr: async (repo, args) => {
        attempts++
        return createDraftPr(repo, args)
      },
    },
  })

  await t.waitFor(() => assert.equal(f.peek().delivery?.status, 'failed'), { timeout: 30_000 })
  const snap = f.peek()
  assert.equal(snap.delivery.status, 'failed')
  assert.equal(snap.delivery.reason, 'mr_unconfirmed')
  assert.equal(snap.delivery.provider, 'gitlab')
  assert.equal(snap.delivery.branch, 'integration/run-f09')
  assert.equal(snap.delivery.remote, 'origin')
  assert.equal(snap.deliveryPending, false)
  assert.equal(attempts, 1)
  assert.equal(await runGit(bare, 'rev-parse', 'refs/heads/integration/run-f09'), f.tip)

  const notice = f.notices.find((n) => n.text.includes('未确认创建 GitLab MR'))
  assert.ok(notice, 'expected unconfirmed MR notice, got: ' + JSON.stringify(f.notices))
  assert.ok(!notice.text.includes('已推送并创建 GitLab Draft MR'))

  // Reopen/status must NOT trigger another automatic push loop
  const reloaded = await f.reopen()
  assert.equal(reloaded.delivery?.status, 'failed')
  assert.equal(reloaded.delivery?.reason, 'mr_unconfirmed')
  assert.equal(reloaded.deliveryPending, false)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(attempts, 1)

  // Now simulate remote branch removed and GitLab MR hook enabled -> manual retry succeeds cleanly
  await runGit(bare, 'branch', '-D', 'integration/run-f09')
  await mkdir(join(bare, 'hooks'), { recursive: true })
  const hookPath = join(bare, 'hooks', 'post-receive')
  await writeFile(
    hookPath,
    '#!/bin/sh\necho "View merge request:" >&2\necho "  http://192.168.1.50/corp/app/-/merge_requests/77" >&2\nexit 0\n',
    'utf8',
  )
  await chmod(hookPath, 0o755)
  const retried = await f.deliver('pr')
  assert.equal(retried.delivery.status, 'pr_created')
  assert.equal(retried.delivery.number, 77)
  assert.equal(attempts, 2)

  // Fast-forward merge still works and merged guard blocks any later PR delivery
  const merged = await f.deliver('merge-ff')
  assert.equal(merged.delivery.status, 'merged')
  const afterMerge = await f.deliver('pr')
  assert.equal(afterMerge.delivery.status, 'merged')
  assert.equal(attempts, 2)
})

test('F09: local bare remote with prProvider=github still rejects forks, and handles push / gh create failures', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-f09-bare-gh-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const bare = join(base, 'remote.git')
  await initBareRemote(bare)
  const repo = await initRepo(join(base, 'repo'))
  await runGit(repo.root, 'remote', 'add', 'origin', bare)
  await runGit(repo.root, 'push', 'origin', 'main')
  const targetRef = 'refs/heads/integration/gh-bare'
  const branch = 'integration/gh-bare'
  const { tipSha } = await addIntegrationCommit(repo, base, targetRef)

  // Fork PR (isCrossRepository: true) rejected even when remote URL is a local path
  const forkRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-bare',
    specId: 'spec',
    prProvider: 'github',
    gh: async () => [{
      url: 'https://github.com/org/repo/pull/50',
      number: 50,
      isDraft: true,
      baseRefName: 'main',
      headRefName: branch,
      headRefOid: tipSha,
      isCrossRepository: true,
      headRepository: { name: 'repo' },
      headRepositoryOwner: { login: 'forker' },
    }],
    ghText: async () => 'https://github.com/org/repo/pull/51\n',
  })
  assert.equal(forkRes.ok, true)
  assert.equal(forkRes.reused, undefined)
  assert.equal(forkRes.number, 51)

  // Unparseable gh pr create stdout returns ok: false with pushed: true
  const badOutRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-bare',
    specId: 'spec',
    prProvider: 'github',
    gh: async () => [],
    ghText: async () => 'unexpected output without url\n',
  })
  assert.equal(badOutRes.ok, false)
  assert.equal(badOutRes.pushed, true)

  // Push failure returns pushed: false and never calls gh
  await runGit(repo.root, 'remote', 'add', 'broken', join(base, 'does-not-exist.git'))
  let ghCalled = false
  const pushFailRes = await createDraftPr(repo, {
    targetRef,
    baseRef: 'main',
    tipSha,
    runId: 'gh-bare',
    specId: 'spec',
    prProvider: 'github',
    remote: 'broken',
    gh: async () => { ghCalled = true; return [] },
    ghText: async () => { ghCalled = true; return '' },
  })
  assert.equal(pushFailRes.ok, false)
  assert.equal(pushFailRes.pushed, false)
  assert.equal(ghCalled, false)
})

test('F09+F10: merge-ff fallback handles reused non-draft GitHub PR and unconfirmed GitLab MR accurately', async (t) => {
  // 1. merge-ff fallback -> reused non-draft GitHub PR (no "Draft" in message or notice)
  const ghBare = await mkdtemp(join(tmpdir(), 'dsh-f09-fb-gh-'))
  t.after(() => rm(ghBare, { recursive: true, force: true }))
  await initBareRemote(ghBare)

  const fGh = await coordinatorFixture(t, {
    onCompleteDelivery: 'merge-ff',
    prProvider: 'github',
    remoteDir: ghBare,
    remoteUrl: 'https://github.com/org/repo.git',
    deliverer: {
      mergeFastForward: async () => ({
        ok: false,
        fallbackEligible: true,
        reason: '目标分支 main 已有新提交，无法快进合并（non-ff）',
      }),
      createDraftPr: (repo, args) =>
        createDraftPr(repo, {
          ...args,
          gh: async () => [{
            url: 'https://github.com/org/repo/pull/66',
            number: 66,
            isDraft: false,
            baseRefName: 'main',
            headRefName: args.targetRef.replace(/^refs\/heads\//, ''),
            headRefOid: args.tipSha,
            isCrossRepository: false,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }],
          ghText: async () => { throw new Error('should reuse') },
        }),
    },
  })
  await t.waitFor(() => assert.equal(fGh.peek().delivery?.status, 'pr_created'), { timeout: 30_000 })
  const ghSnap = fGh.peek()
  assert.equal(ghSnap.delivery.status, 'pr_created')
  assert.equal(ghSnap.delivery.draft, false)
  assert.equal(ghSnap.delivery.reused, true)
  assert.equal(ghSnap.delivery.fallbackFrom, 'merge-ff')
  const ghNotice = fGh.notices.find((n) => n.text.includes('https://github.com/org/repo/pull/66'))
  assert.ok(ghNotice, 'expected fallback PR notice')
  assert.ok(!/Draft/i.test(ghNotice.text), 'fallback notice must not claim Draft: ' + ghNotice.text)
  assert.match(ghNotice.text, /已推送并复用 GitHub PR/)
  assert.match(ghNotice.text, /已自动降级为 PR/)

  // 2. merge-ff automatic fallback -> GitLab silent remote (unconfirmed MR, no pr_created, no retry loop)
  const glBare = await mkdtemp(join(tmpdir(), 'dsh-f10-fb-gl-'))
  t.after(() => rm(glBare, { recursive: true, force: true }))
  await initBareRemote(glBare)

  let fallbackCalls = 0
  const fGl = await coordinatorFixture(t, {
    onCompleteDelivery: 'merge-ff',
    prProvider: 'gitlab',
    remoteDir: glBare,
    deliverer: {
      mergeFastForward: async () => ({
        ok: false,
        fallbackEligible: true,
        reason: '目标分支 main 已有新提交，无法快进合并（non-ff）',
      }),
      createDraftPr: async (repo, args) => {
        fallbackCalls++
        return createDraftPr(repo, args)
      },
    },
  })
  await t.waitFor(() => assert.equal(fGl.peek().delivery?.status, 'failed'), { timeout: 30_000 })
  const snap = fGl.peek()
  assert.equal(snap.delivery.status, 'failed')
  assert.equal(snap.delivery.reason, 'mr_unconfirmed')
  assert.equal(snap.delivery.fallbackAttempted, true)
  assert.equal(snap.delivery.provider, 'gitlab')
  assert.equal(snap.deliveryPending, false)
  assert.equal(fallbackCalls, 1)
  const notice = fGl.notices.find((n) => n.text.includes('降级已推送分支，但未确认创建 GitLab MR'))
  assert.ok(notice, 'expected fallback unconfirmed MR notice, got: ' + JSON.stringify(fGl.notices))
  assert.ok(!notice.text.includes('已推送并创建 GitLab Draft MR'))

  // Manual repeat push on already-pushed silent remote rejects cleanly without recording pr_created
  await assert.rejects(() => fGl.deliver('pr'), /Everything up-to-date/)
  assert.equal(fGl.peek().delivery.status, 'failed')
  assert.equal(fGl.peek().delivery.reason, 'mr_unconfirmed')
})
