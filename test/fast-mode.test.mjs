import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { readLedger } from '../src/dashboard.mjs'
import { mergeFastForward } from '../src/delivery.mjs'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import * as git from '../src/git.mjs'
import { normalizeManifest } from '../src/store.mjs'

const hostCoordKey = Symbol.for('dag-fast-test-coordinator')
const peerStubs = new Map(
  Object.entries({
    '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
    '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
    '@deepseek-ai/schemastery':
      'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
    './coordinator.mjs':
      'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-fast-test-coordinator")](options) } }',
  }),
)
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (peerStubs.has(specifier) && context.parentURL?.endsWith('/src/index.mjs')) {
      return {
        url: 'data:text/javascript,' + encodeURIComponent(peerStubs.get(specifier)),
        shortCircuit: true,
      }
    }
    return next(specifier, context)
  },
})
const { apply, parseFastCommand } = await import('../src/index.mjs')
hook.deregister()

const exec = promisify(execFile)

async function runGit(cwd, ...args) {
  const { stdout } = await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })
  return stdout.trim()
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function waitFor(check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Timed out waiting for condition')
}

async function initRepo(dir, branch = 'main') {
  await mkdir(dir, { recursive: true })
  await runGit(dir, 'init', '-b', branch)
  await runGit(dir, 'config', 'core.autocrlf', 'false')
  await runGit(dir, 'config', 'user.name', 'Test User')
  await runGit(dir, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(dir, 'README.md'), 'init\n')
  await runGit(dir, 'add', 'README.md')
  await runGit(dir, 'commit', '-m', 'initial commit')
  return git.repoInfo(dir)
}

function hostHarness(config = {}, { commands = [] } = {}) {
  const tools = new Map()
  const events = new Map()
  const sections = []
  const disposers = []
  const logs = new Map()
  const root = {
    id: 'captain-fast',
    session: { header: { origin: 'user', cwd: '/tmp/repo' } },
    options: { provider: 'p', model: 'm' },
    followup(msg) {
      const list = logs.get(this.id)?.events ?? []
      list.push({ type: 'message/insert', data: { inserted: [msg] } })
      logs.set(this.id, { inheritedEventCount: 0, events: list })
    },
  }
  const child = {
    id: 'child-fast',
    session: { header: { origin: 'subagent', parentSession: root.id, cwd: '/tmp/wt' } },
  }
  const agents = new Map([[root.id, root], [child.id, child]])
  const calls = []
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    get: () => undefined,
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: () => {},
    },
    systemPrompt: {
      getSectionOrder: () => 50,
      section: (s) => sections.push(s),
    },
    subagents: { startActivation: async () => { throw new Error('unused') } },
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    workingDirectory: { ensure: async () => '/tmp/repo' },
    sessions: {},
    sessionQuery: {
      readSession: async (id) => logs.get(id) ?? { inheritedEventCount: 0, events: [] },
    },
    sessionPersistence: {},
    on: (name, fn) => events.set(name, fn),
    inject(deps, fn) {
      if (deps.includes('commands')) {
        fn({
          commands: { register: (c) => commands.push(c) },
          effect: (cb) => cb(),
        })
      }
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  }
  const coordinator = {
    start: async (req) => {
      calls.push(['start', req])
      return {
        runId: req.runId ?? 'r-fast-auto',
        specId: req.manifest?.spec_id ?? req.manifest?.specId ?? 'fast-spec',
        mode: req.fastAuthorized ? 'active' : 'staged',
        fast: Boolean(req.manifest?.fast),
      }
    },
    attach: async () => ({ failures: [] }),
    close: async () => {},
    updateSettings: () => {},
  }
  globalThis[hostCoordKey] = () => coordinator
  apply(ctx, { requireApproval: true, ...config })
  delete globalThis[hostCoordKey]
  return {
    root,
    child,
    tools,
    events,
    sections,
    calls,
    commands,
    logs,
    async step(messages, agent = root, { turn, step } = {}) {
      const handler = events.get('agent/pre-step')
      return handler({ agent, messages, turn, step, signal: new AbortController().signal }, async () => ({
        kind: 'enter',
        messages: [],
      }))
    },
    async invoke(name, args, agent = root) {
      return tools.get(name).execute(args, { agent, signal: new AbortController().signal })
    },
    async close() {
      for (const d of disposers) await d()
    },
  }
}

test('parseFastCommand enforces word boundary, goal bounds, and attachment-only mode', () => {
  assert.equal(parseFastCommand('faster login'), undefined)
  assert.equal(parseFastCommand('template fix login'), undefined)
  assert.equal(parseFastCommand('fix bug'), undefined)

  assert.deepEqual(parseFastCommand('fast 修复日志时间戳'), { goal: '修复日志时间戳' })
  assert.deepEqual(parseFastCommand('fast   line1\nline2  '), { goal: 'line1\nline2' })
  assert.deepEqual(parseFastCommand('fast', { hasAttachments: true }), { goal: '' })

  assert.match(parseFastCommand('fast').error, /Usage: \/dag fast <goal>/)
  assert.match(parseFastCommand('fast   ').error, /Usage: \/dag fast <goal>/)
  assert.match(parseFastCommand('fast ' + 'a'.repeat(8001)).error, /Usage: \/dag fast <goal>/)
  assert.match(parseFastCommand('fast bad\0goal').error, /Usage: \/dag fast <goal>/)
})

test('normalizeManifest and prepareFinalPlan enforce single-ticket fast-mode invariants', () => {
  const prepared = prepareFinalPlan({
    spec_id: 'quick-fix',
    fast: true,
    tickets: [{ id: 'T1', title: 'Quick fix', prompt: 'Fix typo', files: ['README.md'] }],
  })
  assert.equal(prepared.tickets.length, 1)
  assert.deepEqual(prepared.finalVerification, { mode: 'skip', reason: 'fast mode (/dag fast)' })

  const norm = normalizeManifest(prepared)
  assert.equal(norm.fast, true)
  assert.equal(norm.baseRef, 'HEAD')
  assert.deepEqual(norm.delivery, { mode: 'merge-ff', fallback: 'none' })
  assert.deepEqual(norm.finalVerification, { mode: 'skip', reason: 'fast mode (/dag fast)' })

  // Explicit base_ref is preserved if caller asked for a specific branch.
  const customBase = normalizeManifest({ ...prepared, base_ref: 'release' })
  assert.equal(customBase.baseRef, 'release')

  // Rejects multi-ticket splits, models fan-out, custom checks, read-only tickets, final verifier, review_gate, and PR delivery/fallback.
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'two-tickets',
        fast: true,
        tickets: [
          { id: 'T1', title: 'A', prompt: 'A', files: ['a.js'] },
          { id: 'T2', title: 'B', prompt: 'B', files: ['b.js'] },
        ],
      }),
    /exactly one ticket/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'fanout',
        fast: true,
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'], models: [{ model: 'm1' }, { model: 'm2' }] }],
      }),
    /exactly one ticket/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'custom-check',
        fast: true,
        checks: { unit: [['node', '-v']] },
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'], verify: ['unit'] }],
      }),
    /custom manifest checks/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'ro-ticket',
        fast: true,
        tickets: [{ id: 'T1', title: 'Review', prompt: 'Review', kind: 'review' }],
      }),
    /code-committing ticket/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'with-review-gate',
        fast: true,
        review_gate: true,
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'] }],
      }),
    /review_gate/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'pr-delivery',
        fast: true,
        delivery: 'pr',
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'] }],
      }),
    /merge-ff/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'pr-fallback',
        fast: true,
        delivery: { mode: 'merge-ff', fallback: 'pr' },
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'] }],
      }),
    /fallback/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'with-pr-provider',
        fast: true,
        delivery: { mode: 'merge-ff', fallback: 'none', prProvider: 'github' },
        tickets: [{ id: 'T1', title: 'A', prompt: 'A', files: ['a.js'] }],
      }),
    /prProvider/,
  )
  assert.throws(
    () =>
      prepareFinalPlan({
        spec_id: 'with-verifier',
        fast: true,
        tickets: [{ id: 'V1', title: 'Verify', prompt: 'Verify', agent: 'verifier' }],
      }),
    /Cannot both request final verifier tickets and skip final verification/,
  )
})

test('/dag fast slash command, directive, and one-shot host authorization boundary', async () => {
  const commands = []
  const h = hostHarness({}, { commands })
  try {
    const [cmd] = commands
    assert.match(cmd.input.hint, /fast <goal>/)
    assert.equal(cmd.handler({ rawInput: 'fast', agent: h.root }).kind, 'error')
    assert.equal(cmd.handler({ rawInput: 'fast   ', agent: h.root }).kind, 'error')
    assert.equal(h.logs.size, 0)

    const image = { type: 'image', url: 'file:///tmp/ui.png' }
    const attachRes = cmd.handler({ rawInput: 'fast', attachments: [image], agent: h.root })
    assert.equal(attachRes.kind, 'success')
    const attachMsg = h.logs.get(h.root.id).events.at(-1).data.inserted[0]
    assert.deepEqual(attachMsg.content, [image, { type: 'text', text: '/dag fast' }])

    const res = cmd.handler({ rawInput: 'fast 修复日志格式', agent: h.root })
    assert.equal(res.kind, 'success')
    assert.match(res.text, /fast mode/i)
    const msg = h.logs.get(h.root.id).events.at(-1).data.inserted[0]
    assert.equal(msg.content[0].text, '/dag fast 修复日志格式')

    // Invalid plain /dag fast message gives usage error and grants no fast authorization.
    const invalidOut = await h.step([{ id: 'u-bad', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast' }] }])
    assert.match(invalidOut.messages.at(-1).content[0].text, /do not start or stage/i)

    // Without an active /dag fast turn, dag_run does NOT receive fastAuthorized.
    await h.invoke('dag_run', {
      runId: 'unauth-run',
      manifest: {
        spec_id: 'unauth',
        fast: true,
        tickets: [{ id: 'T1', title: 'Fix', prompt: 'Fix', files: ['a.js'] }],
      },
    })
    assert.equal(h.calls.at(-1)[1].fastAuthorized, undefined)

    // Activate /dag fast turn -> directive is concise fast workflow and grants one-shot fastAuthorized.
    const fastOut = await h.step(
      [{ id: 'u-fast-1', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast 修复日志格式' }] }],
      h.root,
      { turn: 1, step: 1 },
    )
    const directive = fastOut.messages.at(-1).content[0].text
    assert.match(directive, /fast mode \(\/dag fast\)/i)
    assert.match(directive, /call dag_preset_subagent/i)
    assert.match(directive, /VERY FIRST step/i)
    assert.match(directive, /Goal: 修复日志格式/)

    // Subsequent steps in the SAME turn receive empty claimed inbox batches (messages: []) in real DSH;
    // the fast grant must survive across steps of the same turn so a quick read before dag_run still works.
    await h.step([], h.root, { turn: 1, step: 2 })

    // First dag_run in this turn gets fastAuthorized: true, base_ref: 'HEAD', fast: true, and skip finalVerification.
    await h.invoke('dag_run', {
      runId: 'fast-run-1',
      manifest: {
        spec_id: 'log-fix',
        tickets: [{ id: 'T1', title: 'Fix log', prompt: 'Fix log format', files: ['src/log.mjs'] }],
      },
    })
    const firstCall = h.calls.at(-1)[1]
    assert.equal(firstCall.fastAuthorized, true)
    assert.equal(firstCall.manifest.fast, true)
    assert.equal(firstCall.manifest.base_ref, 'HEAD')
    assert.deepEqual(firstCall.manifest.finalVerification, { mode: 'skip', reason: 'fast mode (/dag fast)' })

    // Replaying the exact same runId in the same turn stays authorized (idempotency).
    await h.invoke('dag_run', {
      runId: 'fast-run-1',
      manifest: {
        spec_id: 'log-fix',
        tickets: [{ id: 'T1', title: 'Fix log', prompt: 'Fix log format', files: ['src/log.mjs'] }],
      },
    })
    assert.equal(h.calls.at(-1)[1].fastAuthorized, true)

    // A SECOND distinct run in the SAME turn cannot reuse the one-shot grant.
    await h.invoke('dag_run', {
      runId: 'fast-run-2',
      manifest: {
        spec_id: 'second-run',
        tickets: [{ id: 'T1', title: 'Sneaky', prompt: 'Sneaky', files: ['b.js'] }],
      },
    })
    assert.equal(h.calls.at(-1)[1].fastAuthorized, undefined)
    assert.equal(h.calls.at(-1)[1].manifest.fast, undefined)

    // A subsequent ordinary user message revokes any unconsumed grant.
    await h.step(
      [{ id: 'u-fast-2', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast 另一个任务' }] }],
      h.root,
      { turn: 2, step: 1 },
    )
    await h.step([
      { id: 'u-fast-2', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast 另一个任务' }] },
      { id: 'u-next', source: { kind: 'user' }, content: [{ type: 'text', text: '算了先别做' }] },
    ], h.root, { turn: 3, step: 1 })
    await h.invoke('dag_run', {
      runId: 'after-revoke',
      manifest: {
        spec_id: 'after-revoke',
        tickets: [{ id: 'T1', title: 'Fix', prompt: 'Fix', files: ['a.js'] }],
      },
    })
    assert.equal(h.calls.at(-1)[1].fastAuthorized, undefined)

    // A new turn with empty messages also revokes any unconsumed grant from an earlier turn.
    await h.step(
      [{ id: 'u-fast-3', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast 另一个任务' }] }],
      h.root,
      { turn: 4, step: 1 },
    )
    await h.step([], h.root, { turn: 5, step: 1 })
    await h.invoke('dag_run', {
      runId: 'after-turn-change',
      manifest: {
        spec_id: 'after-turn-change',
        tickets: [{ id: 'T1', title: 'Fix', prompt: 'Fix', files: ['a.js'] }],
      },
    })
    assert.equal(h.calls.at(-1)[1].fastAuthorized, undefined)

    // Workers never receive /dag fast directives.
    const workerOut = await h.step(
      [{ id: 'u-w', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag fast x' }] }],
      h.child,
    )
    assert.equal(workerOut.messages.length, 0)
  } finally {
    await h.close()
  }
})

test('Coordinator rejects unauthorized fast manifest; authorized fast run skips approval/review/finalVerifier, merges into current feature branch, and cleans up worktree', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-fast-ok-'))
  const cwd = join(base, 'repo')
  let coordinator
  t.after(async () => {
    await coordinator?.close()
    await rm(base, { recursive: true, force: true })
  })
  await initRepo(cwd, 'main')
  const mainSha = await runGit(cwd, 'rev-parse', 'main')
  await runGit(cwd, 'switch', '-c', 'feat/fast-target')
  const featBaseSha = await runGit(cwd, 'rev-parse', 'HEAD')

  const notices = []
  const prompts = []
  const worktreePaths = []
  let prCalls = 0
  coordinator = new Coordinator({
    requireApproval: true,
    autoCleanup: false,
    onCompleteDelivery: 'manual',
    reviewOnComplete: true,
    notify: async (n) => {
      notices.push(n)
      return true
    },
    deliverer: {
      mergeFastForward,
      createDraftPr: async () => {
        prCalls++
        return { ok: true }
      },
    },
    launch: async ({ cwd: wCwd, childId, prompt, runId, ticketId, attempt }) => {
      prompts.push(prompt)
      worktreePaths.push(wCwd)
      return {
        childId,
        result: (async () => {
          await writeFile(join(wCwd, 'fast-feature.txt'), 'implemented via /dag fast\n')
          await runGit(wCwd, 'add', 'fast-feature.txt')
          await runGit(
            wCwd,
            'commit',
            '-m',
            'feat: fast change',
            '-m',
            `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
          )
          return { ok: true, detail: 'DAG-Outcome: done' }
        })(),
        dispose: async () => {},
      }
    },
  })

  const manifest = prepareFinalPlan({
    spec_id: 'fast-feat',
    fast: true,
    tickets: [{ id: 'T1', title: 'Add fast feature', prompt: 'Create fast-feature.txt', files: ['fast-feature.txt'] }],
  })

  // Without host fastAuthorized=true, Coordinator refuses fast mode.
  await assert.rejects(
    () => coordinator.start({ cwd, parentId: 'cap-fast', runId: 'run-unauth', manifest }),
    /explicit \/dag fast/,
  )

  // With fastAuthorized=true, starts immediately in active mode despite requireApproval: true!
  const started = await coordinator.start({
    cwd,
    parentId: 'cap-fast',
    runId: 'run-fast-ok',
    manifest,
    fastAuthorized: true,
  })
  assert.equal(started.mode, 'active')
  assert.equal(started.fast, true)
  assert.equal(started.baseRef, 'HEAD')
  assert.deepEqual(started.deliveryConfig, { mode: 'merge-ff', prProvider: 'auto', fallback: 'none' })
  assert.equal(started.tickets.length, 1)

  const [file] = coordinator.runs.keys()
  await waitFor(() => {
    const snap = coordinator.peek(file)
    return snap?.delivery?.status === 'merged' && snap?.cleanup?.cleaned === 1
  })

  const finalSnap = coordinator.peek(file)
  assert.equal(finalSnap.complete, true)
  assert.equal(finalSnap.delivery.status, 'merged')
  assert.equal(finalSnap.delivery.targetBranch, 'feat/fast-target')
  assert.equal(finalSnap.delivery.branchDeleted, true)
  assert.equal(finalSnap.cleanup.cleaned, 1)
  assert.equal(finalSnap.cleanupPending, false)
  assert.equal(finalSnap.deliveryPending, false)
  assert.equal(prCalls, 0)

  // Worker received fast-mode self-check instruction.
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Fast mode \(\/dag fast\): no separate final verifier/)

  // Current feature branch advanced, main stayed untouched, integration branch & worktree removed.
  const newFeatSha = await runGit(cwd, 'rev-parse', 'feat/fast-target')
  assert.notEqual(newFeatSha, featBaseSha)
  assert.equal(newFeatSha, finalSnap.verifiedSha)
  assert.equal(await runGit(cwd, 'rev-parse', 'main'), mainSha)
  assert.equal(await git.localRefExists(await git.repoInfo(cwd), 'refs/heads/integration/run-fast-ok'), false)
  assert.equal(await exists(worktreePaths[0]), false)

  // reviewOnComplete was skipped: no review prompt in run_completed notice, and delivery_merged notice fired.
  const completionNotice = notices.find((n) => n.text.includes('fast mode will automatically fast-forward merge into feat/fast-target'))
  assert.ok(completionNotice)
  assert.doesNotMatch(completionNotice.text, /Review step:/)
  assert.ok(notices.some((n) => n.text.includes('已快进合并到 feat/fast-target')))

  // Cold ledger read preserves fast: true and merged delivery state.
  const cold = readLedger(file, { runId: 'run-fast-ok', parentId: 'cap-fast' }, true, 16)
  assert.equal(cold.fast, true)
  assert.equal(cold.delivery.status, 'merged')
})

test('Fast mode retains both local integration branch and worktree without pushing or creating PR when fast-forward merge is blocked', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-fast-blocked-'))
  const cwd = join(base, 'repo')
  let coordinator
  t.after(async () => {
    await coordinator?.close()
    await rm(base, { recursive: true, force: true })
  })
  await initRepo(cwd, 'main')

  // Make the main worktree dirty with a tracked modification so ff-only merge is safely refused.
  await writeFile(join(cwd, 'README.md'), 'dirty local edits\n')

  const notices = []
  const worktreePaths = []
  let prCalls = 0
  coordinator = new Coordinator({
    requireApproval: true,
    autoCleanup: true,
    onCompleteDelivery: 'manual',
    notify: async (n) => {
      notices.push(n)
      return true
    },
    deliverer: {
      mergeFastForward,
      createDraftPr: async () => {
        prCalls++
        return { ok: true, url: 'https://example.invalid/pr/1', number: 1 }
      },
    },
    launch: async ({ cwd: wCwd, childId, runId, ticketId, attempt }) => {
      worktreePaths.push(wCwd)
      return {
        childId,
        result: (async () => {
          await writeFile(join(wCwd, 'new-file.txt'), 'fast work\n')
          await runGit(wCwd, 'add', 'new-file.txt')
          await runGit(
            wCwd,
            'commit',
            '-m',
            'feat: work in worktree',
            '-m',
            `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
          )
          return { ok: true, detail: 'DAG-Outcome: done' }
        })(),
        dispose: async () => {},
      }
    },
  })

  const manifest = prepareFinalPlan({
    spec_id: 'fast-dirty',
    fast: true,
    tickets: [{ id: 'T1', title: 'Add file', prompt: 'Create new-file.txt', files: ['new-file.txt'] }],
  })
  await coordinator.start({
    cwd,
    parentId: 'cap-fast',
    runId: 'run-fast-dirty',
    manifest,
    fastAuthorized: true,
  })
  const [file] = coordinator.runs.keys()
  await waitFor(() => coordinator.peek(file)?.delivery?.status === 'failed')

  const snap = coordinator.peek(file)
  assert.equal(snap.delivery.status, 'failed')
  assert.equal(snap.delivery.fallbackSkipped, true)
  assert.equal(snap.delivery.branch, 'integration/run-fast-dirty')
  assert.equal(snap.cleanup.cleaned, 0)
  assert.equal(snap.cleanupPending, false)
  assert.equal(prCalls, 0, 'fast mode must never push or fall back to Draft PR/MR')

  // Both local integration branch and ticket worktree remain intact!
  const repo = await git.repoInfo(cwd)
  assert.equal(await git.localRefExists(repo, 'refs/heads/integration/run-fast-dirty'), true)
  assert.equal(await exists(worktreePaths[0]), true)

  // Captain was notified that local branch & worktree were retained without pushing.
  await waitFor(() => notices.some((n) => n.text.includes('保留本地集成分支 integration/run-fast-dirty 与工单工作树')))

  // Once the user cleans the main working tree and triggers manual merge-ff, it merges AND auto-cleans the worktree.
  await runGit(cwd, 'checkout', '--', 'README.md')
  await coordinator.deliver(file, 'merge-ff', { tipSha: snap.verifiedSha })
  await waitFor(() => coordinator.peek(file)?.cleanup?.cleaned === 1)
  assert.equal(await git.localRefExists(repo, 'refs/heads/integration/run-fast-dirty'), false)
  assert.equal(await exists(worktreePaths[0]), false)
  assert.equal(await runGit(cwd, 'rev-parse', 'main'), snap.verifiedSha)
})

test('Fast mode retains local branch and worktree on diverged target branch (non-ff) and on worker failure', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-fast-edge-'))
  const cwdDiverged = join(base, 'repo-diverged')
  const cwdFailed = join(base, 'repo-failed')
  const coordinators = []
  t.after(async () => {
    for (const c of coordinators) await c.close()
    await rm(base, { recursive: true, force: true })
  })

  // Case 1: Target branch moves forward while worker runs -> non-ff fails locally with no PR fallback and keeps worktree.
  await initRepo(cwdDiverged, 'main')
  let divergedWt = null
  let prCalls = 0
  const coordDiverged = new Coordinator({
    requireApproval: true,
    autoCleanup: true,
    onCompleteDelivery: 'manual',
    notify: async () => true,
    deliverer: {
      mergeFastForward,
      createDraftPr: async () => {
        prCalls++
        return { ok: true }
      },
    },
    launch: async ({ cwd: wCwd, childId, runId, ticketId, attempt }) => {
      divergedWt = wCwd
      return {
        childId,
        result: (async () => {
          // Advance main concurrently before worker commits.
          await writeFile(join(cwdDiverged, 'other.txt'), 'concurrent main commit\n')
          await runGit(cwdDiverged, 'add', 'other.txt')
          await runGit(cwdDiverged, 'commit', '-m', 'concurrent main update')
          await writeFile(join(wCwd, 'fast.txt'), 'fast work\n')
          await runGit(wCwd, 'add', 'fast.txt')
          await runGit(
            wCwd,
            'commit',
            '-m',
            'feat: fast work',
            '-m',
            `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
          )
          return { ok: true, detail: 'DAG-Outcome: done' }
        })(),
        dispose: async () => {},
      }
    },
  })
  coordinators.push(coordDiverged)
  await coordDiverged.start({
    cwd: cwdDiverged,
    parentId: 'cap-fast',
    runId: 'run-fast-nonff',
    manifest: prepareFinalPlan({
      spec_id: 'fast-nonff',
      fast: true,
      tickets: [{ id: 'T1', title: 'Fast work', prompt: 'Create fast.txt', files: ['fast.txt'] }],
    }),
    fastAuthorized: true,
  })
  const [divergedFile] = coordDiverged.runs.keys()
  await waitFor(() => coordDiverged.peek(divergedFile)?.delivery?.status === 'failed')
  const divergedSnap = coordDiverged.peek(divergedFile)
  assert.equal(divergedSnap.delivery.fallbackSkipped, true)
  assert.match(divergedSnap.delivery.error, /non-ff|无法快进合并/)
  assert.equal(prCalls, 0)
  assert.equal(divergedSnap.cleanup.cleaned, 0)
  assert.equal(await git.localRefExists(await git.repoInfo(cwdDiverged), 'refs/heads/integration/run-fast-nonff'), true)
  assert.equal(await exists(divergedWt), true)

  // Case 2: Worker reports failed -> ticket moves to REJECTED, no merge and worktree preserved.
  await initRepo(cwdFailed, 'main')
  const initialSha = await runGit(cwdFailed, 'rev-parse', 'main')
  let failedWt = null
  const coordFailed = new Coordinator({
    requireApproval: true,
    autoCleanup: true,
    onCompleteDelivery: 'manual',
    notify: async () => true,
    deliverer: { mergeFastForward, createDraftPr: async () => ({ ok: true }) },
    launch: async ({ cwd: wCwd, childId }) => {
      failedWt = wCwd
      return {
        childId,
        result: (async () => {
          await writeFile(join(wCwd, 'wip.txt'), 'partial work\n')
          return { ok: true, detail: 'Tests failed.\nDAG-Outcome: failed — unit test failed' }
        })(),
        dispose: async () => {},
      }
    },
  })
  coordinators.push(coordFailed)
  await coordFailed.start({
    cwd: cwdFailed,
    parentId: 'cap-fast',
    runId: 'run-fast-fail',
    manifest: prepareFinalPlan({
      spec_id: 'fast-fail',
      fast: true,
      tickets: [{ id: 'T1', title: 'Fast fix', prompt: 'Fix it', files: ['wip.txt'] }],
    }),
    fastAuthorized: true,
  })
  const [failedFile] = coordFailed.runs.keys()
  await waitFor(() => coordFailed.peek(failedFile)?.tickets?.[0]?.status === 'REJECTED')
  const failedSnap = coordFailed.peek(failedFile)
  assert.equal(failedSnap.complete, false)
  assert.equal(failedSnap.delivery, null)
  assert.equal(failedSnap.cleanup.cleaned, 0)
  assert.equal(await runGit(cwdFailed, 'rev-parse', 'main'), initialSha)
  assert.equal(await exists(failedWt), true)
})
