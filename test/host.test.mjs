import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as afterPublication } from 'node:timers/promises'

// These are host-contract tests. Git/SQLite and the scheduler have separate tests.
// Test at the Cordis boundary without requiring an installed DSH profile or an API key.
const definitions = new Map(
  Object.entries({
    '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
    '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
    '@deepseek-ai/schemastery':
      'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
    './coordinator.mjs':
      'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-test-coordinator")](options) } }',
  }),
)
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (definitions.has(specifier) && context.parentURL?.endsWith('/src/index.mjs')) {
      return {
        url: 'data:text/javascript,' + encodeURIComponent(definitions.get(specifier)),
        shortCircuit: true,
      }
    }
    return next(specifier, context)
  },
})
const { apply } = await import('../src/index.mjs')
hook.deregister()

function harness(extra = {}, { commands, importer } = {}) {
  const calls = [],
    roster = new Map(),
    logs = new Map(),
    tools = new Map(),
    events = new Map(),
    sections = []
  let cleanup, api
  const controller = {}
  for (const action of ['start', 'attach', 'status', 'pause', 'resume', 'retry', 'stop', 'cancel', 'cleanup', 'add', 'ask', 'reply', 'mailbox', 'close']) {
    controller[action] = async (request) => {
      calls.push([action, request])
      return { action }
    }
  }
  controller.workerActivity = async () => true
  globalThis[Symbol.for('dag-test-coordinator')] = (opts) => {
    api = opts
    return controller
  }
  function add(id, header = {}) {
    const session = { header: { id, ...header } }
    const log = { session: session.header, inheritedEventCount: 0, events: [] }
    const agent = {
      id,
      session,
      followup(message) {
        log.events.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } })
      },
    }
    logs.set(id, log)
    roster.set(id, agent)
    return agent
  }
  const root = add('root'),
    child = add('child', { origin: 'subagent', delegationDepth: 1, parentSession: 'root' })
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
      },
      guard(fn) {
        events.set('guard', fn)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
      },
      getSectionOrder() {
        return 1
      },
    },
    agents: { get: (id) => roster.get(id), list: () => [...roster.values()] },
    workingDirectory: { ensure: async () => '/repo' },
    sessions: { flush: async () => true },
    sessionQuery: {
      readSession: async (id) => {
        if (!logs.has(id)) throw Error('missing')
        return logs.get(id)
      },
    },
    subagents: {},
    logger: { warn() {} },
    get: () => undefined,
    on: (name, fn) => events.set(name, fn),
    effect: (start) => {
      cleanup = start()
    },
    // Only the commands service is offered; the Web and settings mounts stay out of these tests.
    ...(commands && {
      inject: (names, fn) => {
        if (names[0] !== 'commands') return
        fn({ effect: (start) => start(), commands: { register: (c) => (commands.push(c), () => {}) } })
      },
    }),
  }
  const checks = { lint: [['node', '--check', 'index.js']] }
  apply(ctx, { checks, maxWorkers: 3, checkTimeoutMs: 500, ...extra }, importer ? { importer } : undefined)
  const invoke = (key, args, agent = root) =>
    tools.get(key).execute(args, { agent, signal: new AbortController().signal })
  return {
    ctx,
    root,
    child,
    api,
    roster,
    logs,
    events,
    calls,
    tools,
    sections,
    checks,
    invoke,
    controller,
    close: () => cleanup(),
  }
}

test('the expected tools register, bind captain identity and checks, and auto-attach root sessions', async () => {
  const h = harness()
  await afterPublication()
  assert.deepEqual(h.calls, [['attach', { cwd: '/repo', parentId: 'root' }]])
  assert.deepEqual(
    [...h.tools.keys()],
    [
      'dag_run',
      'dag_status',
      'dag_pause',
      'dag_resume',
      'dag_retry',
      'dag_stop',
      'dag_cancel',
      'dag_cleanup',
      'dag_add',
      'dag_import',
      'dag_template',
      'dag_usage',
      'dag_budget_settle',
      'dag_ask',
      'dag_reply',
      'dag_artifact',
      'dag_mailbox',
      'dag_preset_subagent',
    ],
  )
  await h.invoke('dag_run', {
    manifest: '{"specId":"x"}',
    runId: 'r',
    checks: { bad: ['sh'] },
    maxWorkers: 999,
  })
  assert.deepEqual(h.calls.at(-1)[1], {
    cwd: '/repo',
    parentId: 'root',
    runId: 'r',
    manifest: { specId: 'x' },
  })
  assert.deepEqual(h.api.checks, h.checks)
  assert.equal(h.api.maxWorkers, 3)
  await assert.rejects(h.invoke('dag_pause', { runId: 'r' }, h.child), /top-level/)
  await assert.rejects(h.invoke('dag_run', { manifest: {} }, { ...h.root }), /top-level/)
  await h.invoke('dag_retry', { runId: 'r', id: 'A', parentId: 'forged', cwd: '/etc' })
  assert.deepEqual(h.calls.at(-1)[1], { cwd: '/repo', parentId: 'root', runId: 'r', id: 'A' })
  await h.invoke('dag_retry', { runId: 'r', id: 'A', isolated: true })
  assert.equal(h.calls.at(-1)[1].isolated, true)
  await h.close()
})

test('a recovery scan logs each failed run by its runId', async () => {
  const h = harness()
  const warnings = []
  h.ctx.logger.warn = (line) => warnings.push(line)
  h.controller.attach = async () => ({
    attached: ['good'],
    failures: [
      { runId: 'locked', error: 'Another DSH coordinator owns this run: x' },
      { runId: 'corrupt', error: 'Cannot read the run ledger x: file is not a database' },
    ],
  })
  await afterPublication()
  await afterPublication()
  assert.deepEqual(warnings, [
    'DAG recovery scan, run locked: Another DSH coordinator owns this run: x',
    'DAG recovery scan, run corrupt: Cannot read the run ledger x: file is not a database',
  ])
  await h.close()
})

test('a recovery scan reports each failed run to the captain, not only the host log', async () => {
  const h = harness()
  h.controller.attach = async () => ({
    attached: [],
    failures: [
      { runId: 'locked', error: 'Another DSH coordinator owns this run: x', file: '/repo/runs/locked/state.sqlite' },
      {
        runId: 'corrupt',
        error: 'Cannot read the run ledger x: file is not a database',
        file: '/repo/runs/corrupt/state.sqlite',
      },
    ],
  })
  await afterPublication()
  await afterPublication()
  await afterPublication()
  const inbox = h.logs
    .get('root')
    .events.filter((event) => event.type === 'agent/inbox/spliced')
    .map((event) => event.data.inserted[0])
  const byId = new Map(inbox.map((message) => [message.source.eventId, message]))
  assert.deepEqual([...byId.keys()].sort(), ['recovery-failed:corrupt', 'recovery-failed:locked'])
  assert.match(byId.get('recovery-failed:locked').content[0].text, /恢复失败：Another DSH coordinator owns this run/)
  assert.match(byId.get('recovery-failed:corrupt').content[0].text, /Cannot read the run ledger/)
  await h.close()
})

test('dag_cleanup is a captain-only run tool and autoCleanup defaults on', async () => {
  const h = harness()
  assert.deepEqual(h.tools.get('dag_cleanup').parameters, { runId: h.tools.get('dag_status').parameters.runId })
  assert.equal(h.api.autoCleanup, true)
  assert.equal(harness({ autoCleanup: false }).api.autoCleanup, false)
  await h.invoke('dag_cleanup', { runId: 'old-run', cwd: '/etc' })
  assert.deepEqual(h.calls.at(-1), ['cleanup', { cwd: '/repo', parentId: 'root', runId: 'old-run' }])
  const before = h.calls.length
  await assert.rejects(h.invoke('dag_cleanup', { runId: 'old-run' }, h.child), /top-level/)
  assert.equal(h.calls.length, before)
  await h.close()
})

test('local child launch uses a worktree and caller-delivered completion, drains the exact handle', async () => {
  const h = harness(),
    signal = new AbortController().signal
  let received,
    closeCount = 0,
    settle
  h.ctx.subagents.startActivation = async (spec) => {
    received = spec
    return {
      childId: 'task-1',
      result: new Promise((r) => {
        settle = r
      }),
      dispose: async () => {
        closeCount++
      },
    }
  }
  const request = {
    parentId: 'root',
    childId: 'task-1',
    cwd: '/repo-wt',
    prompt: 'Implement A',
    signal,
    runId: 'r',
    ticketId: 'A',
    attempt: 1,
  }
  const activation = await h.api.launch(request)
  assert.equal(Object.hasOwn(received, 'request'), false)
  assert.equal(received.parent, h.root)
  assert.deepEqual(received.prompt, [{ type: 'text', text: request.prompt }])
  assert.equal(received.cwd, request.cwd)
  assert.equal(received.childId, 'task-1')
  assert.equal(received.delivery, 'caller')
  assert.equal(received.provider, 'spawn')
  assert.equal(received.signal, signal)
  await Promise.all([activation.dispose(), activation.dispose()])
  assert.equal(closeCount, 1)
  settle({ stopReason: 'error', diagnostic: 'network', output: [{ type: 'text', text: 'Looks done' }] })
  assert.deepEqual(await activation.result, { ok: false, detail: 'error — network' })
  const full = Object.assign(new Error('full'), { code: 'ACTIVATION_LIMIT_REACHED' })
  h.ctx.subagents.startActivation = async () => {
    throw full
  }
  await assert.rejects(h.api.launch(request), (error) => error === full)
  await assert.rejects(h.api.launch({ ...request, cwd: 'relative' }), /absolute/)
  await h.close()
})

test('built-in agent presets are the default; profile presets replace them; a preset model reaches the child', async () => {
  assert.deepEqual(Object.keys(harness().api.agents), [
    'architect',
    'debugger',
    'implementer',
    'frontend',
    'scribe',
    'verifier',
    'explorer',
    'auditor',
    'reviewer',
  ])
  assert.equal(harness().api.requireApproval, true, 'runs wait for the user by default')
  assert.equal(harness({ requireApproval: false }).api.requireApproval, false)
  const agents = { reviewer: { instructions: 'Review only.', model: 'fast-1', provider: 'acme' } }
  const h = harness({ agents })
  assert.deepEqual(h.api.agents, agents)
  const received = []
  h.ctx.subagents.startActivation = async (spec) => {
    received.push(spec)
    return { childId: spec.childId, result: new Promise(() => {}), dispose: async () => {} }
  }
  const request = {
    parentId: 'root',
    cwd: '/repo-wt',
    prompt: 'x',
    signal: new AbortController().signal,
    runId: 'r',
    ticketId: 'A',
    attempt: 1,
  }
  await h.api.launch({ ...request, childId: 'c1', agentOptions: { provider: 'acme', model: 'fast-1' } })
  await h.api.launch({ ...request, childId: 'c2' })
  assert.equal(Object.hasOwn(received[0], 'request'), false)
  assert.equal(Object.hasOwn(received[1], 'request'), false)
  assert.deepEqual(received[0].agentOptions, { provider: 'acme', model: 'fast-1' })
  assert.equal(Object.hasOwn(received[1], 'agentOptions'), false)
  await h.close()
})

test('notification dedup survives missed flush receipt and only acknowledges a durable inbox', async () => {
  const h = harness()
  const event = { parentId: 'root', eventId: 'r.complete', text: 'Ready' }
  // A candidate superseded while resolving the captain cannot reach the inbox.
  assert.equal(await h.api.notify({ ...event, eventId: 'stale', current: async () => false }), false)
  assert.equal(h.logs.get('root').events.length, 0)
  h.ctx.sessions.flush = async () => false
  assert.equal(await h.api.notify(event), false)
  h.ctx.sessions.flush = async () => true
  assert.deepEqual(await Promise.all([h.api.notify(event), h.api.notify(event)]), [true, true])
  assert.equal(h.logs.get('root').events.length, 1)
  assert.equal(h.logs.get('root').events[0].data.inserted[0].source.eventId, 'r.complete')
  h.roster.delete('root')
  assert.equal(await h.api.notify({ ...event, eventId: 'r.followup' }), false)
  h.ctx.get = () => ({
    resolveAgent: async () => {
      h.roster.set('root', h.root)
      return { agent: h.root }
    },
  })
  assert.equal(await h.api.notify({ ...event, eventId: 'r.followup' }), true)
  await h.close()
})

test('unknown owners, live workers, incomplete turns, and wrong session lineage prevent retry', async () => {
  const h = harness(),
    attempt = { parentId: 'root', childId: 'child' }
  assert.equal(await h.api.canRetry(attempt), false)
  h.roster.delete('child')
  const events = h.logs.get('child').events
  events.push({ type: 'turn/start', data: {} })
  assert.equal(await h.api.canRetry(attempt), false)
  events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(await h.api.canRetry(attempt), true)
  assert.equal(await h.api.canRetry({ ...attempt, parentId: 'elsewhere' }), false)
  events.push({ type: 'agent/inbox/spliced', data: { inserted: [{ id: 'later-message' }] } })
  assert.equal(await h.api.canRetry(attempt), false)
  assert.equal(await h.api.canRetry({ ...attempt, childId: 'unknown' }), false)
  await h.close()
})

test('DSH step and tool guards fence the retired child even after cd, ordinary DSH children stay available', async () => {
  const h = harness()
  const own = h.logs.get('child').events
  own.push(
    { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
    { type: 'working-directory/change', data: { cwd: '/original-attempt' } },
    { type: 'working-directory/change', data: { cwd: '/unrelated-later-cwd' } },
  )
  let decision = 'authorized',
    count = 0
  const activities = []
  h.controller.workerActivity = async (identity, kind) => activities.push({ identity, kind })
  h.controller.childAuthorization = async ({ parentId, childId, cwd }) => {
    assert.deepEqual([parentId, childId, cwd], ['root', 'child', '/original-attempt'])
    return decision
  }
  const step = () =>
    h.events.get('agent/pre-step')({ agent: h.child }, () => {
      count++
      return { kind: 'enter' }
    })
  const tool = () =>
    h.events.get('tools/pre-execute')({ agent: h.child }, () => {
      count++
      return { kind: 'allow' }
    })
  assert.equal((await step()).kind, 'enter')
  assert.equal((await tool()).kind, 'allow')
  assert.deepEqual(activities.map((a) => a.kind), ['model-step', 'tool'])
  assert.equal(activities[0].identity.cwd, '/original-attempt')
  decision = 'retired'
  assert.equal((await tool()).kind, 'deny')
  assert.equal((await step()).kind, 'reject')
  assert.match(h.events.get('guard')({ agent: h.child }), /no longer owns/)
  assert.equal(count, 2)
  assert.equal(activities.length, 2, 'retired worker calls are not progress')
  const plain = { ...h.child, id: 'plain' }
  h.logs.set('plain', {
    inheritedEventCount: 0,
    events: [{ type: 'subagent/descriptor', data: { label: 'normal child' } }],
  })
  assert.equal(await h.events.get('agent/pre-step')({ agent: plain }, () => true), true)
  await h.close()
})

test('missing telemetry does not revoke an authorized worker; a lease revoked during an activity callback is fenced', async () => {
  for (const [event, accepted, rejected] of [['agent/pre-step', 'enter', 'reject'], ['tools/pre-execute', 'allow', 'deny']]) {
    const h = harness()
    h.logs.get('child').events.push({ type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } })
    let authorization = 'authorized'
    h.controller.childAuthorization = async () => authorization
    h.controller.workerActivity = async () => false
    const invoke = () => h.events.get(event)({ agent: h.child }, () => ({ kind: accepted }))
    assert.equal((await invoke()).kind, accepted)
    h.controller.workerActivity = async () => { authorization = 'retired'; return false }
    assert.equal((await invoke()).kind, rejected)
    await h.close()
  }
})

test('dag_stop is captain-only and ignores forged execution identity; worker warning defaults are disabled', async () => {
  const h = harness()
  assert.equal(h.api.workerTimeoutMs, 0)
  assert.equal(h.api.workerIdleTimeoutMs, 0)
  assert.deepEqual(Object.keys(h.tools.get('dag_stop').parameters), ['runId', 'id'])
  await h.invoke('dag_stop', { runId: 'r', id: 'A', parentId: 'forged', cwd: '/etc' })
  assert.deepEqual(h.calls.at(-1), ['stop', { cwd: '/repo', parentId: 'root', runId: 'r', id: 'A' }])
  await assert.rejects(h.invoke('dag_stop', { runId: 'r', id: 'A' }, h.child), /top-level/)
  await h.close()
})

test('dag_add is a captain-only tool that appends tickets; its cap defaults to 20 and the captain is told about it', async () => {
  const h = harness()
  assert.equal(h.api.maxAppendedTickets, 20)
  assert.equal(harness({ maxAppendedTickets: 5 }).api.maxAppendedTickets, 5)
  const tool = h.tools.get('dag_add')
  assert.deepEqual(Object.keys(tool.parameters), ['runId', 'tickets'])
  assert.equal(tool.parameters.runId.required, true)
  assert.equal(tool.parameters.tickets.required, true)
  assert.match(tool.description, /approval/)
  await h.invoke('dag_add', { runId: 'r', tickets: '[{"id":"X"}]', cwd: '/etc', parentId: 'forged' })
  assert.deepEqual(h.calls.at(-1), ['add', { cwd: '/repo', parentId: 'root', runId: 'r', tickets: [{ id: 'X' }] }])
  await h.invoke('dag_add', { runId: 'r', tickets: [{ id: 'Y' }] })
  assert.deepEqual(h.calls.at(-1)[1].tickets, [{ id: 'Y' }])
  const before = h.calls.length
  await assert.rejects(h.invoke('dag_add', { runId: 'r', tickets: [] }, h.child), /top-level/)
  assert.equal(h.calls.length, before)
  assert.match(h.tools.get('dag_run').description, /dag_add/)
  assert.match(h.sections.map((s) => (typeof s.text === 'function' ? s.text() : s.text)).join('\n'), /dag_add.*approval/)
  await h.close()
})

test('dag_import is captain-only, reads in the captain cwd, and the captain is told to keep declared edges', async () => {
  const seen = []
  const h = harness({}, { importer: async (q) => (seen.push(q), { dependencyMode: 'declared', manifest: { tickets: [] } }) })
  const tool = h.tools.get('dag_import')
  assert.deepEqual(Object.keys(tool.parameters), ['spec', 'repo'])
  assert.equal(tool.parameters.spec.required, true)
  const out = await h.invoke('dag_import', { spec: '#1', repo: 'o/r', cwd: '/etc' })
  assert.equal(out.dependencyMode, 'declared')
  assert.deepEqual(seen, [{ cwd: '/repo', spec: '#1', repo: 'o/r' }])
  await assert.rejects(h.invoke('dag_import', { spec: '#1' }, h.child), /top-level/)
  assert.equal(seen.length, 1)
  const text = h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text()
  assert.match(text, /dag_import/)
  assert.match(text, /declared, keep every ticket and its depends_on exactly/)
  assert.match(text, /does not report back to GitHub/)
  const on = harness({ trackerWriteback: 'close' }).sections.find((s) => s.name === 'tool:dsh-agent-teams').text()
  assert.match(on, /reports each integrated GitHub ticket on its issue \(close\)/)
  assert.doesNotMatch(text, /reviews each run once/)
  const review = harness({ reviewOnComplete: true })
  assert.equal(review.api.reviewOnComplete, true)
  assert.match(review.sections.find((s) => s.name === 'tool:dsh-agent-teams').text(), /reviews each run once.*reviewer ticket/)
  await h.close()
})

test('mailbox tools derive trusted caller identity and reject ordinary, retired and replaced workers', async () => {
  const h = harness()
  await afterPublication()
  const args = { runId: 'r', to: 'A', requestKey: 'q', question: 'API shape?', cwd: '/forged', childId: 'forged', parentId: 'other', lease: 'forged' }
  await h.invoke('dag_ask', args)
  assert.deepEqual(h.calls.at(-1), ['ask', { cwd: '/repo', parentId: 'root', runId: 'r', to: 'A', requestKey: 'q', question: 'API shape?' }])
  await assert.rejects(h.invoke('dag_mailbox', {}, h.child), /no longer owns/)
  // The fixture was cached as an ordinary child; a different live DAG child is
  // recognized from its original descriptor, not its current working directory.
  const log = { inheritedEventCount: 0, events: [
    { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
    { type: 'working-directory/change', data: { cwd: '/assigned-worktree' } },
    { type: 'working-directory/change', data: { cwd: '/other-repository' } },
  ] }
  const worker = { id: 'worker', session: { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'root', cwd: '/repo' } } }
  h.roster.set(worker.id, worker)
  h.logs.set(worker.id, log)
  h.controller.childAuthorization = async (identity) => {
    assert.equal(identity.cwd, '/assigned-worktree')
    assert.equal(identity.childId, 'worker')
    return 'authorized'
  }
  await h.invoke('dag_reply', { id: 'thread', answer: 'keep it', cwd: '/forged', childId: 'forged', parentId: 'other' }, worker)
  assert.deepEqual(h.calls.at(-1), ['reply', { cwd: '/assigned-worktree', childId: 'worker', parentId: 'root', runId: undefined, id: 'thread', answer: 'keep it' }])
  await h.invoke('dag_mailbox', { id: 'thread', limit: 1 }, worker)
  assert.equal(h.calls.at(-1)[0], 'mailbox')
  await assert.rejects(h.invoke('dag_ask', args, { ...worker }), /exact live caller/)
  h.controller.childAuthorization = async () => 'retired'
  await assert.rejects(h.invoke('dag_mailbox', {}, worker), /no longer owns/)
  h.controller.childAuthorization = async () => { h.roster.delete(worker.id); return 'authorized' }
  await assert.rejects(h.invoke('dag_mailbox', {}, worker), /no longer live/)
  assert.match(h.tools.get('dag_ask').description, /does not pause.*release a worker slot/)
  assert.match(h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text(), /untrusted collaboration data/)
  await h.close()
})

test('A+F is the default: end mode with file selection, and the captain is told to write check_meta', async () => {
  const h = harness()
  assert.equal(h.api.integrationMode, 'end')
  assert.equal(h.api.selectChecksByFiles, true)
  const text = h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text()
  assert.match(text, /Integration mode: end, with checks selected by changed files/)
  assert.match(text, /every check when none is marked fast/)
  assert.match(text, /"check_meta": \{"<id>": \{"files": \["<glob>", \.\.\.\], "fast": true\|false\}\}/)
  assert.match(text, /Tell the user which checks you marked fast/)
  await h.close()
  // A profile that set each and off explicitly keeps the old behavior and prompt.
  const each = harness({ integrationMode: 'each', selectChecksByFiles: false })
  assert.equal(each.api.integrationMode, 'each')
  assert.equal(each.api.selectChecksByFiles, false)
  assert.doesNotMatch(each.sections.find((s) => s.name === 'tool:dsh-agent-teams').text(), /Integration mode|check_meta/)
  await each.close()
})

test('the captain section states the check timeout, global worker cap default, preset choice and how conflicts are handled', async () => {
  const defaults = harness({ maxWorkers: undefined })
  assert.equal(defaults.api.maxWorkers, 16)
  await defaults.close()

  const h = harness({ checkTimeoutMs: 600000, maxWorkers: 16 })
  const text = h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text()
  assert.match(text, /600 seconds before it times out/)
  assert.match(text, /Omit max_workers by default so runs share the profile’s global worker cap \(currently 16\)/)
  assert.match(text, /ready tickets up to available slots dispatch at once and any extras wait until a slot frees up/)
  assert.match(text, /Set max_workers and state that limit only when the user explicitly asks for a per-run cap/)
  assert.match(text, /do not guess or fill a per-run number from member count, ticket count, file conflicts, or the current global setting, and do not ask the user to pick a per-run concurrency number/)
  assert.match(text, /Handle ordering and shared-file contention with genuine depends_on and the files\/fileOverlaps rules below/)
  assert.doesNotMatch(text, /Set max_workers explicitly/)
  assert.match(text, /Prefer passing \{"import_from": "<spec>", "tickets": \[\{"id": "\.\.\.", "agent": "\.\.\.", "files": \[\.\.\.\]\}\]\} to dag_run/)
  assert.match(text, /omit "max_workers" unless the user explicitly requested a per-run cap/)
  assert.match(text, /preset that matches how much judgement it needs/)
  assert.match(text, /architect for the root ticket/)
  assert.match(text, /scribe for docs, comments, config and the mechanical ticket that registers upstream modules/)
  assert.match(text, /debugger for bug fixes and failing checks, which automatic fix tickets also use/)
  assert.match(text, /conflict is sent back to the ticket worker automatically/)
  assert.match(text, /retry or add a repair ticket; do not edit a ticket worktree yourself/)
  await h.close()
})

test('the captain section says when to use the plugin, names Agent Teams, lists the trusted checks and the /dag command', async () => {
  const h = harness({ checks: { lint: [['node', '--check', 'index.js']], 'unit-tests': [['npm', 'test']] } })
  const section = h.sections.find((s) => s.name === 'tool:dsh-agent-teams')
  const text = typeof section.text === 'function' ? section.text() : section.text
  assert.match(text, /Agent Teams/i, 'the plugin answers to Agent Teams requests')
  assert.match(text, /one or more tickets/i, 'small explicit tasks also use a ticket')
  assert.match(text, /explicitly/i)
  assert.match(text, /\/dag/)
  assert.match(text, /ordinary request outside Agent Teams can stay direct/i)
  assert.match(text, /lint.*unit-tests|unit-tests.*lint/s, 'the configured check IDs are listed by name')
  assert.match(text, /verification is optional/i, 'verify may be left empty')
  assert.match(text, /"checks"/, 'the captain may write its own checks into the manifest')
  assert.match(text, /approves these commands/i, 'and the user approves them')
  // The live settings are read each time, so a newly saved check shows up.
  const none = harness({ checks: {} }).sections.find((s) => s.name === 'tool:dsh-agent-teams')
  const noneText = typeof none.text === 'function' ? none.text() : none.text
  assert.match(noneText, /no checks configured/i)
  assert.doesNotMatch(noneText, /stop and ask the user/i, 'an empty profile no longer blocks the captain')
  await h.close()
})

test('the /dag slash command is registered and replays the goal as a user message', async () => {
  const commands = []
  const h = harness({}, { commands })
  assert.equal(commands.length, 1)
  const cmd = commands[0]
  assert.equal(cmd.name, 'dag')
  assert.match(cmd.description, /Agent Teams/)
  const sent = []
  const agent = { followup: (m) => sent.push(m) }
  assert.equal(cmd.handler({ rawInput: '   ', agent }).kind, 'error')
  assert.equal(sent.length, 0)
  assert.equal(cmd.handler({ rawInput: ' 重构登录模块', agent }).kind, 'success')
  assert.equal(sent[0].content[0].text, '/dag 重构登录模块')
  assert.equal(sent[0].source.kind, 'user')
  await h.close()
})

test('a template is opt-in, previews without starting, and hands its draft to ordinary dag_run', async () => {
  const commands = []
  const h = harness({}, { commands })
  try {
    const [cmd] = commands
    for (const input of ['template', 'template typo 登录', 'template fix ']) {
      assert.equal(cmd.handler({ rawInput: input, agent: h.root }).kind, 'error')
    }
    assert.equal(h.logs.get(h.root.id).events.length, 0)
    assert.equal(cmd.handler({ rawInput: 'template fix 登录失败', agent: h.root }).kind, 'success')
    const message = h.logs.get(h.root.id).events[0].data.inserted[0]
    const step = h.events.get('agent/pre-step')
    const enter = { kind: 'enter', messages: [] }
    const route = messages => step({ agent: h.root, messages }, async () => enter)
    const selected = (await route([message])).messages.at(-1).content[0].text
    assert.match(selected, /selected the fix workflow template/)
    assert.match(selected, /dag_template[\s\S]*dag_run[\s\S]*Goal: 登录失败/)
    const plain = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    assert.match((await route([plain('/dag template fix')])).messages[0].content[0].text, /do not start or stage/)
    assert.doesNotMatch((await route([plain('/dag fix login')])).messages[0].content[0].text, /dag_template/)

    const args = { template: 'fix', spec_id: 'login-fix', goal: '登录失败' }
    await assert.rejects(async () => h.invoke('dag_template', args, h.child), /top-level captain/)
    const before = h.calls.filter(([action]) => action === 'start').length
    const manifest = await h.invoke('dag_template', args)
    assert.equal(Object.hasOwn(manifest, 'max_workers'), false)
    assert.equal(Object.hasOwn(manifest, 'maxWorkers'), false)
    assert.deepEqual(manifest.tickets.map(t => t.id), ['reproduce', 'fix', 'regression'])
    assert.equal(manifest.tickets[1].agent, 'debugger')
    assert.equal(manifest.tickets[2].agent, 'verifier')
    assert.equal(manifest.tickets[2].finalVerifier, true)
    assert.equal(h.calls.filter(([action]) => action === 'start').length, before)
    await h.invoke('dag_run', { manifest })
    assert.deepEqual(h.calls.find(([action]) => action === 'start')[1].manifest, manifest)
    const custom = { ...manifest, max_workers: 2 }
    await h.invoke('dag_run', { manifest: custom })
    assert.deepEqual(h.calls.filter(([action]) => action === 'start').at(-1)[1].manifest, custom)
  } finally {
    await h.close()
  }
})

test('a user message starting with /dag adds a captain directive with the goal; other messages and workers are untouched', async () => {
  const h = harness()
  const step = h.events.get('agent/pre-step')
  const user = (text) => ({ id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const enter = { kind: 'enter', messages: [] }
  const run = (messages, agent = h.root) => step({ agent, messages, signal: new AbortController().signal }, async () => enter)

  const decision = await run([user('/dag 给登录页加记住我，并补测试和文档')])
  assert.equal(decision.kind, 'enter')
  const directive = decision.messages.at(-1)
  assert.equal(directive.source.kind, 'dsh-agent-teams-command')
  const said = directive.content[0].text
  assert.match(said, /dag_run/)
  assert.match(said, /Goal: 给登录页加记住我，并补测试和文档/)
  assert.match(said, /lint/, 'the directive names the usable check IDs')

  const empty = await run([user('/dag')])
  assert.match(empty.messages.at(-1).content[0].text, /ask the user/i)
  // A command name that only starts with dag, prose and older messages do not trigger it.
  for (const text of ['/dagger now', '请用 /dag 吗', '我们团队讨论一下']) assert.equal(await run([user(text)]), enter, text)
  assert.equal(await run([user('/dag A'), { id: 'a', source: { kind: 'assistant' }, content: [] }, user('继续')]), enter)
  // Workers never receive the captain directive.
  assert.notEqual((await run([user('/dag X')], h.child)).messages?.at(-1)?.source?.kind, 'dsh-agent-teams-command')
  await h.close()
})

test('natural language never injects a forced captain directive', async () => {
  const h = harness()
  const step = h.events.get('agent/pre-step')
  const user = (text) => ({ id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const enter = { kind: 'enter', messages: [] }
  const run = (messages, agent = h.root) => step({ agent, messages, signal: new AbortController().signal }, async () => enter)

  for (const text of ['帮我用 Agent Teams 重构登录模块', '不要用 Agent Teams', 'Agent Teams 是什么？',
    'Do not use agent teams', 'Only preview Agent Teams', '用AgentTeams做', 'subagent team', '/auto-dag 做这个']) {
    assert.equal(await run([user(text)]), enter, text)
  }
  // The explicit /dag command still injects the directive.
  const both = await run([user('/dag 用 Agent Teams 做 X')])
  assert.equal(both.messages.length, 1)
  assert.match(both.messages[0].content[0].text, /\/dag command[\s\S]*Goal: 用 Agent Teams 做 X/)
  // Only the latest user message counts, and workers never receive the directive.
  assert.equal(await run([user('Agent Teams A'), { id: 'a', source: { kind: 'assistant' }, content: [] }, user('继续')]), enter)
  assert.notEqual((await run([user('Agent Teams X')], h.child)).messages?.at(-1)?.source?.kind, 'dsh-agent-teams-command')
  await h.close()
})

test('/dag carries the built-in orchestration workflow: no default auto-checks, default final verifier ticket', async () => {
  const h = harness()
  const section = h.sections.find((s) => s.name === 'tool:dsh-agent-teams')
  const sys = typeof section.text === 'function' ? section.text() : section.text
  assert.match(sys, /no separate auto-dag skill is required/i)
  assert.match(sys, /do NOT add manifest "checks"/i)
  assert.match(sys, /include one distinct verifier ticket at the end of the DAG by default/i)

  const step = h.events.get('agent/pre-step')
  const user = (text) => ({ id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const enter = { kind: 'enter', messages: [] }
  const run = (messages) => step({ agent: h.root, messages, signal: new AbortController().signal }, async () => enter)

  const dagText = (await run([user('/dag 给设置页加导出功能')])).messages.at(-1).content[0].text
  assert.match(dagText, /built-in captain orchestration workflow/i)
  assert.match(dagText, /spec_snapshot/)
  assert.match(dagText, /per member or per individual ticket/i)
  assert.match(dagText, /omit max_workers by default so the run shares the global worker cap/i)
  assert.match(dagText, /set max_workers only when the user explicitly asks for a per-run cap/i)
  assert.match(dagText, /never guess a number from member count, ticket count, file conflicts, or the global setting/i)
  assert.match(dagText, /any user-requested max_workers cap/i)
  assert.doesNotMatch(dagText, /set explicit max_workers/i)
  assert.doesNotMatch(dagText, /ticket dependencies, max_workers,/i)
  assert.match(dagText, /Do NOT add manifest "checks" \/ "check_meta" or populate ticket verify by default/i)
  assert.match(dagText, /include 1 distinct verifier ticket at the end of the DAG by default/i)
  assert.match(dagText, /git merge --ff-only <verifiedSha>/)
  assert.doesNotMatch(dagText, /git merge --ff-only integration\//)
  assert.match(dagText, /final_verification:.*skip.*reason/)
  assert.match(dagText, /NOT_RUN/)
  assert.doesNotMatch(dagText, /dag_template/)

  const tplText = (await run([user('/dag template feature 给设置页加导出功能')])).messages.at(-1).content[0].text
  assert.match(tplText, /dag_template/)
  assert.match(tplText, /omit max_workers unless the user explicitly asks for a per-run cap/i)
  assert.match(tplText, /any user-requested max_workers cap/i)
  assert.doesNotMatch(tplText, /stages, concurrency,/i)
  assert.match(tplText, /do NOT add extra stages outside the template or manifest checks\/verify unless/i)
  await h.close()
})

test('/dag command declares input.attachments: true', async () => {
  const commands = []
  const h = harness({}, { commands })
  assert.equal(commands[0].input.attachments, true)
  await h.close()
})

test('/dag with goal and attachments forwards attachment blocks in order ahead of the text block', async () => {
  const commands = []
  const h = harness({}, { commands })
  const [cmd] = commands
  const sent = []
  const agent = { followup: (m) => sent.push(m) }
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }
  const file = { type: 'file', mediaType: 'text/plain', filename: 'spec.txt', data: 'aGVsbG8=' }

  const res = cmd.handler({ rawInput: '  实现导出功能 ', attachments: [image, file], agent })
  assert.equal(res.kind, 'success')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].source.kind, 'user')
  assert.deepEqual(sent[0].content, [image, file, { type: 'text', text: '/dag 实现导出功能' }])
  await h.close()
})

test('/dag with attachments and blank input succeeds, while blank input without attachments errors', async () => {
  const commands = []
  const h = harness({}, { commands })
  const [cmd] = commands
  const sent = []
  const agent = { followup: (m) => sent.push(m) }
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }

  assert.equal(cmd.handler({ rawInput: '   ', attachments: [], agent }).kind, 'error')
  assert.equal(sent.length, 0)

  const res = cmd.handler({ rawInput: '   ', attachments: [image], agent })
  assert.equal(res.kind, 'success')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].content, [image, { type: 'text', text: '/dag' }])
  await h.close()
})

test('invalid /dag template command with attachments returns error without calling followup', async () => {
  const commands = []
  const h = harness({}, { commands })
  const [cmd] = commands
  const sent = []
  const agent = { followup: (m) => sent.push(m) }
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }

  for (const rawInput of ['template', 'template unknown 目标', 'template fix   ']) {
    assert.equal(cmd.handler({ rawInput, attachments: [image], agent }).kind, 'error', rawInput)
  }
  assert.equal(sent.length, 0)
  await h.close()
})

test('/dag handler stays backward compatible when attachments is omitted', async () => {
  const commands = []
  const h = harness({}, { commands })
  const [cmd] = commands
  const sent = []
  const agent = { followup: (m) => sent.push(m) }

  assert.equal(cmd.handler({ rawInput: '', agent }).kind, 'error')
  assert.equal(sent.length, 0)
  assert.equal(cmd.handler({ rawInput: '修复超时', agent }).kind, 'success')
  assert.deepEqual(sent[0].content, [{ type: 'text', text: '/dag 修复超时' }])
  await h.close()
})

test('agent/pre-step detects /dag with leading attachments and injects worker-relay guidance', async () => {
  const h = harness()
  const step = h.events.get('agent/pre-step')
  const enter = { kind: 'enter', messages: [] }
  const run = (messages) => step({ agent: h.root, messages, signal: new AbortController().signal }, async () => enter)
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }
  const file = { type: 'file', mediaType: 'text/plain', filename: 'notes.md', data: 'bm90ZXM=' }

  const decision = await run([
    { id: 'u1', source: { kind: 'user' }, content: [image, file, { type: 'text', text: '/dag 根据设计稿更新设置页' }] },
  ])
  const directive = decision.messages.at(-1)
  assert.equal(directive.source.kind, 'dsh-agent-teams-command')
  const text = directive.content[0].text
  assert.match(text, /isolated subagent sessions/i)
  assert.match(text, /cannot directly view captain chat attachments/i)
  assert.match(text, /spec_snapshot/)
  assert.match(text, /readable local paths/i)
  assert.match(text, /Goal: 根据设计稿更新设置页/)

  const textOnly = (await run([
    { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag 根据设计稿更新设置页' }] },
  ])).messages.at(-1).content[0].text
  assert.doesNotMatch(textOnly, /cannot directly view captain chat attachments/i)
  await h.close()
})

test('agent/pre-step injects worker-relay guidance for /dag template with leading attachments', async () => {
  const h = harness()
  const step = h.events.get('agent/pre-step')
  const enter = { kind: 'enter', messages: [] }
  const run = (messages) => step({ agent: h.root, messages, signal: new AbortController().signal }, async () => enter)
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }

  const text = (await run([
    { id: 'u1', source: { kind: 'user' }, content: [image, { type: 'text', text: '/dag template fix 登录页样式错位' }] },
  ])).messages.at(-1).content[0].text
  assert.match(text, /selected the fix workflow template/)
  assert.match(text, /isolated subagent sessions/i)
  assert.match(text, /cannot directly view captain chat attachments/i)
  assert.match(text, /spec_snapshot/)
  assert.match(text, /Goal: 登录页样式错位/)
  await h.close()
})

test('agent/pre-step handles attachment-only /dag without claiming no goal was given', async () => {
  const h = harness()
  const step = h.events.get('agent/pre-step')
  const enter = { kind: 'enter', messages: [] }
  const run = (messages) => step({ agent: h.root, messages, signal: new AbortController().signal }, async () => enter)
  const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }

  const text = (await run([
    { id: 'u1', source: { kind: 'user' }, content: [image, { type: 'text', text: '/dag' }] },
  ])).messages.at(-1).content[0].text
  assert.match(text, /isolated subagent sessions/i)
  assert.match(text, /inspect the attached images\/files/i)
  assert.doesNotMatch(text, /No goal was given/i)
  await h.close()
})


test('dag_run completes an inline plan with one verifier before approval and keeps explicit opt-outs', async () => {
  const h = harness({ agents: {} })
  try {
    const manifest = { spec_id: 'example', tickets: [{ id: 'A', title: 'build' }] }
    await h.invoke('dag_run', { manifest })
    const submitted = h.calls.at(-1)[1].manifest
    assert.equal(submitted.tickets.length, 2)
    assert.equal(submitted.tickets[1].finalVerifier, true)
    assert.deepEqual(submitted.tickets[1].dependsOn, ['A'])
    assert.equal(submitted.tickets[1].agent, undefined, 'missing verifier preset uses the default route')
    assert.equal(submitted.checks, undefined)
    assert.deepEqual(submitted.finalVerification, { mode: 'required' })
    assert.deepEqual(h.calls.at(-1)[1].legacyInput, manifest, 'only the untouched request can match an old plan')
    assert.equal(manifest.tickets.length, 1, 'does not mutate input')
    const policy = { mode: 'skip', reason: 'User explicitly opted out' }
    await h.invoke('dag_run', { manifest: { ...manifest, final_verification: policy } })
    assert.deepEqual(h.calls.at(-1)[1].manifest, { ...manifest, finalVerification: policy })
    assert.equal(Object.hasOwn(h.calls.at(-1)[1], 'legacyInput'), false)
    await h.invoke('dag_run', { manifest: { ...manifest, finalVerification: { mode: 'required' } } })
    assert.equal(Object.hasOwn(h.calls.at(-1)[1], 'legacyInput'), false)
    await h.invoke('dag_run', { manifest: { ...manifest, tickets: [
      ...manifest.tickets, { id: 'V', title: 'verify', final_verifier: true },
    ] } })
    assert.equal(Object.hasOwn(h.calls.at(-1)[1], 'legacyInput'), false)
  } finally { await h.close() }
})

test('the host carries detailed final receipts without relaxing worker report limits', async () => {
  const h = harness()
  try {
    const output = async (text, finalVerifier) => {
      h.ctx.subagents.startActivation = async ({ childId }) => ({
        childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }),
        dispose: async () => {},
      })
      const activation = await h.api.launch({ parentId: 'root', childId: 'test-child', cwd: '/repo-wt', prompt: 'test',
        signal: new AbortController().signal, runId: 'r', ticketId: 'V', attempt: 1, finalVerifier })
      return activation.result
    }
    const detail = '结果'.repeat(3000)
    assert.deepEqual(await output(detail, true), { ok: true, detail })
    assert.equal((await output(detail, false)).detail.length, 4096)
    const tooLong = await output('界'.repeat(22000), true)
    assert.equal(tooLong.ok, false)
    assert.equal(tooLong.detailTruncated, true)
  } finally { await h.close() }
})
