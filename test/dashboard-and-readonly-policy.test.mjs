import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RunCatalog, mountApproval, readLedger, resetProviderCache } from '../src/dashboard.mjs'
import { builtinAgents } from '../src/agents.mjs'
import { Coordinator } from '../src/coordinator.mjs'
import { READ_ONLY_REPORT_ARTIFACT, READ_ONLY_REPORT_LIMIT, RunStore, normalizeManifest } from '../src/store.mjs'
import { WORKER_REPORT_LIMIT } from '../src/handoffs.mjs'

const definitions = new Map(
  Object.entries({
    '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
    '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
    '@deepseek-ai/schemastery':
      'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
    './coordinator.mjs':
      'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-ro-test-coordinator")](options) } }',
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

const approvalHeaders = { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' }

const llm = {
  listProviders: () => [{ id: 'acme', name: 'Acme' }],
  listModels: async () => [
    { id: 'fast-1', name: 'Fast 1' },
    { id: 'deep-2', name: 'Deep 2' },
  ],
  resolveModelInfo: async (_provider, id) => ({
    reasoning: id === 'deep-2' ? { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } : { efforts: [] },
  }),
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: dir,
    encoding: 'utf8',
  }).trim()
  return { head, commonDir }
}

function makeApprovalEndpoint(getLlm = () => llm, customApprove) {
  let route
  const calls = []
  const key = 'a'.repeat(64)
  const catalog = { entries: () => [{ key, file: '/runs/a/state.sqlite' }] }
  const coordinator = {
    runs: new Map([['/runs/a/state.sqlite', {}]]),
    async approve(file, choices, options) {
      calls.push({ file, choices, options })
      return customApprove ? customApprove(file, choices, options) : { mode: 'active', choices }
    },
    async discard() {
      return { mode: 'cancelled' }
    },
  }
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalog, coordinator, getLlm)
  const post = (body) =>
    route.fetch(
      new Request('http://localhost' + route.path, {
        method: 'POST',
        headers: approvalHeaders,
        body: JSON.stringify({ key, ...body }),
      }),
    )
  return { post, calls }
}

function makeHostHarness(extraConfig = {}) {
  const { agentPresets, ...pluginConfig } = extraConfig
  const tools = new Map()
  const events = new Map()
  const sections = []
  const logs = new Map()
  const activations = []
  const root = { id: 'root', session: { header: { id: 'root', origin: 'user', delegationDepth: 0, cwd: '/repo' } } }
  const agentsMap = new Map([['root', root]])
  let cleanup
  let coordOpts
  const controller = {
    attach: async () => ({ attached: [], failures: [] }),
    close: async () => {},
    workerActivity: async () => true,
    childAuthorization: async () => 'authorized',
  }
  globalThis[Symbol.for('dag-ro-test-coordinator')] = (opts) => {
    coordOpts = opts
    return controller
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    on(event, fn) {
      events.set(event, fn)
    },
    effect(fn) {
      cleanup = fn
    },
    get(service) {
      if (service === 'llm') return llm
      if (service === 'agentPresets') return agentPresets
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
      },
      guard(fn) {
        events.set('guard', fn)
      },
    },
    systemPrompt: {
      getSectionOrder: () => 50,
      section(s) {
        sections.push(s)
      },
    },
    workingDirectory: { ensure: async (agent) => agent.session.header.cwd },
    agents: {
      get: (id) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    sessions: { flush: async () => true },
    sessionQuery: {
      readSession: async (id) =>
        logs.get(id) ?? { inheritedEventCount: 0, session: { origin: 'subagent', parentSession: 'root' }, events: [] },
    },
    subagents: {
      startActivation: async (spec) => {
        let resolveResult
        const result = new Promise((resolve) => {
          resolveResult = resolve
        })
        const handle = {
          childId: spec.childId,
          messageId: 'm-' + (activations.length + 1),
          result,
          resolve: resolveResult,
          dispose: async () => {},
        }
        activations.push({ ...spec, handle })
        return handle
      },
    },
  }
  apply(ctx, { checks: {}, ...pluginConfig })
  return {
    ctx,
    coordOpts,
    controller,
    tools,
    events,
    sections,
    logs,
    root,
    agentsMap,
    activations,
    close: () => cleanup?.(),
  }
}

test('RunCatalog.read projects live concurrency, presets[].maxConcurrent, kind, fanoutFrom, instanceLabel, and waitReason', (t) => {
  const root = makeTempDir(t, 'dag-dash-live-')
  const catalog = new RunCatalog(join(root, 'profile'))
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const file = join(repoDir, 'state.sqlite')
  const db = new RunStore(file)
  const agents = {
    reviewer: { name: '审查', description: '代码审查', instructions: 'Review.', provider: 'acme', model: 'fast-1', maxConcurrent: 0 },
    verifier: { name: '验收员', description: '验收', instructions: 'Verify.', provider: '', model: '', maxConcurrent: 1 },
  }
  try {
    const manifest = normalizeManifest(
      {
        spec_id: 'live-proj',
        tickets: [
          {
            id: 'R',
            title: 'Multi-model review',
            kind: 'review',
            agent: 'reviewer',
            models: [
              { id: 'R-fast', label: 'fast-1', provider: 'acme', model: 'fast-1' },
              { id: 'R-deep', label: 'deep-2', provider: 'acme', model: 'deep-2' },
            ],
          },
          { id: 'V', title: 'Final verify', agent: 'verifier', depends_on: ['R'] },
        ],
      },
      {},
      agents,
    )
    const meta = {
      runId: 'run-live',
      parentId: 'captain-1',
      repo: { root: repoDir, commonDir: join(repoDir, '.git') },
      ref: 'refs/heads/integration/run-live',
      baseSha: 'a'.repeat(40),
      manifest,
      policyHash: 'p',
      mode: 'active',
    }
    db.init(meta)
    catalog.remember(file, meta, 100)

    const liveConcurrency = {
      sessionActive: 2,
      sessionLimit: 4,
      runActive: 1,
      runLimit: null,
      roleActive: { verifier: 1 },
      roleLimits: { verifier: 1 },
      hostCapacityUntil: 0,
    }
    const attachedCoordinator = {
      maxWorkers: 4,
      agents,
      runs: new Map([[file, {}]]),
      peek: () => ({
        mode: 'active',
        complete: false,
        counts: { RUNNING: 1, PENDING: 2 },
        maxWorkers: 4,
        rawMaxWorkers: null,
        concurrency: liveConcurrency,
        presets: [
          { id: 'reviewer', name: '审查', description: '代码审查', provider: 'acme', model: 'fast-1', reasoningEffort: '', maxConcurrent: 0 },
          { id: 'verifier', name: '验收员', description: '验收', provider: '', model: '', reasoningEffort: '', maxConcurrent: 1 },
        ],
        tickets: [
          {
            id: 'R-fast',
            title: 'Multi-model review',
            kind: 'review',
            readOnly: true,
            fanoutFrom: 'R',
            instanceLabel: 'fast-1',
            status: 'RUNNING',
            waitReason: null,
            agent: 'reviewer',
            dependsOn: [],
            attempt: 1,
          },
          {
            id: 'R-deep',
            title: 'Multi-model review',
            kind: 'review',
            readOnly: true,
            fanoutFrom: 'R',
            instanceLabel: 'deep-2',
            status: 'PENDING',
            waitReason: { kind: 'session-capacity', active: 4, limit: 4 },
            agent: 'reviewer',
            dependsOn: [],
            attempt: 0,
          },
          {
            id: 'V',
            title: 'Final verify',
            kind: null,
            readOnly: false,
            fanoutFrom: null,
            instanceLabel: null,
            status: 'PENDING',
            waitReason: { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 },
            agent: 'verifier',
            dependsOn: ['R-fast', 'R-deep'],
            attempt: 0,
          },
        ],
      }),
    }

    const view = catalog.read(attachedCoordinator, null, 'captain-1')
    assert.deepEqual(view.selected.concurrency, liveConcurrency)
    assert.deepEqual(
      view.selected.presets.map((p) => [p.id, p.maxConcurrent]),
      [
        ['reviewer', 0],
        ['verifier', 1],
      ],
    )
    const byId = new Map(view.selected.tickets.map((row) => [row.id, row]))
    assert.equal(byId.get('R-fast').kind, 'review')
    assert.equal(byId.get('R-fast').readOnly, true)
    assert.equal(byId.get('R-fast').fanoutFrom, 'R')
    assert.equal(byId.get('R-fast').instanceLabel, 'fast-1')
    assert.equal(byId.get('R-fast').waitReason, null)
    assert.deepEqual(byId.get('R-deep').waitReason, { kind: 'session-capacity', active: 4, limit: 4 })
    assert.deepEqual(byId.get('V').waitReason, { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 })
    assert.equal(byId.get('V').readOnly, false)
  } finally {
    db.close()
  }
})

test('cold readLedger projects static kind, fanoutFrom, instanceLabel, presets[].maxConcurrent, and static waitReason while omitting concurrency', (t) => {
  const root = makeTempDir(t, 'dag-dash-cold-')
  const catalog = new RunCatalog(join(root, 'profile'))
  const agents = {
    reviewer: { name: '审查', description: '代码审查', instructions: 'Review.', provider: 'acme', model: 'fast-1', maxConcurrent: 0 },
    verifier: { name: '验收员', description: '验收', instructions: 'Verify.', provider: '', model: '', maxConcurrent: 1 },
  }

  const createColdRun = (name, mode, at) => {
    const repoDir = join(root, name)
    mkdirSync(repoDir, { recursive: true })
    const file = join(repoDir, 'state.sqlite')
    const db = new RunStore(file)
    const manifest = normalizeManifest(
      {
        spec_id: 'cold-' + name,
        tickets: [
          {
            id: 'REV',
            title: 'Audit API',
            kind: 'audit',
            agent: 'reviewer',
            models: [
              { id: 'REV-a', label: 'fast-1', provider: 'acme', model: 'fast-1' },
              { id: 'REV-b', label: 'deep-2', provider: 'acme', model: 'deep-2' },
            ],
          },
          { id: 'SYN', title: 'Synthesize', agent: 'verifier', depends_on: ['REV'] },
        ],
      },
      {},
      agents,
    )
    const meta = {
      runId: 'run-' + name,
      parentId: 'captain-cold',
      repo: { root: repoDir, commonDir: join(repoDir, '.git') },
      ref: 'refs/heads/integration/run-' + name,
      baseSha: 'b'.repeat(40),
      manifest,
      policyHash: 'p',
      mode: mode === 'paused' ? 'active' : mode,
    }
    db.init(meta)
    if (mode === 'paused') db.setMode('paused')
    catalog.remember(file, meta, at)
    return { db, file, entry: { runId: meta.runId, parentId: meta.parentId } }
  }

  const activeRun = createColdRun('active', 'active', 3)
  const stagedRun = createColdRun('staged', 'staged', 2)
  const pausedRun = createColdRun('paused', 'paused', 1)

  try {
    // Complete REV-a (read-only) so SYN has 1/2 dependencies done, while REV-b stays ready PENDING.
    const claimed = activeRun.db.claim('REV-a', {
      baseSha: 'b'.repeat(40),
      childId: randomUUID(),
      path: join(root, 'probe-a'),
      branch: null,
    })
    assert.equal(
      activeRun.db.completeReadOnly('REV-a', claimed.lease, {
        attempt: claimed.attempt,
        childId: claimed.childId,
        reviewedSha: 'b'.repeat(40),
        message: 'Done',
        detail: 'Audit findings',
        complete: false,
      }),
      true,
    )

    const now = Date.now()
    const directCold = readLedger(activeRun.file, activeRun.entry, true, 16, agents, now)
    assert.equal(Object.hasOwn(directCold, 'concurrency'), false, 'cold readLedger must omit live concurrency')
    assert.deepEqual(
      directCold.presets.map((p) => [p.id, p.maxConcurrent]),
      [
        ['reviewer', 0],
        ['verifier', 1],
      ],
    )
    const coldById = new Map(directCold.tickets.map((row) => [row.id, row]))
    assert.equal(coldById.get('REV-a').kind, 'audit')
    assert.equal(coldById.get('REV-a').readOnly, true)
    assert.equal(coldById.get('REV-a').fanoutFrom, 'REV')
    assert.equal(coldById.get('REV-a').instanceLabel, 'fast-1')
    assert.equal(coldById.get('REV-a').waitReason, null)
    // REV-b is ready PENDING on an unattached run: never fabricate session/role capacity wait reasons!
    assert.equal(coldById.get('REV-b').waitReason, null)
    // SYN still has 1 of 2 dependencies integrated: static dependency waitReason is projected.
    assert.deepEqual(coldById.get('SYN').waitReason, { kind: 'dependencies', done: 1, total: 2 })

    // RunCatalog.read on cold runs preserves static wait reasons and omits concurrency.
    const coldCoord = { maxWorkers: 16, agents, runs: new Map() }
    const entries = new Map(catalog.entries('captain-cold').map((e) => [e.runId, e.key]))

    const activeView = catalog.read(coldCoord, entries.get('run-active'), 'captain-cold').selected
    assert.equal(Object.hasOwn(activeView, 'concurrency'), false)
    assert.equal(activeView.tickets.find((x) => x.id === 'REV-b').waitReason, null)
    assert.deepEqual(activeView.tickets.find((x) => x.id === 'SYN').waitReason, { kind: 'dependencies', done: 1, total: 2 })

    const stagedView = catalog.read(coldCoord, entries.get('run-staged'), 'captain-cold').selected
    assert.equal(Object.hasOwn(stagedView, 'concurrency'), false)
    assert.deepEqual(stagedView.tickets.find((x) => x.id === 'REV-a').waitReason, { kind: 'plan-approval' })

    const pausedView = catalog.read(coldCoord, entries.get('run-paused'), 'captain-cold').selected
    assert.equal(Object.hasOwn(pausedView, 'concurrency'), false)
    assert.deepEqual(pausedView.tickets.find((x) => x.id === 'REV-a').waitReason, { kind: 'paused' })
  } finally {
    activeRun.db.close()
    stagedRun.db.close()
    pausedRun.db.close()
  }
})

test('POST /api/agent-teams.approve validates cloneOf choices, safeId, duplicates, and model routes', async () => {
  resetProviderCache()
  const { post, calls } = makeApprovalEndpoint()

  const validChoices = [
    { id: 'R', agent: 'reviewer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'R-deep', cloneOf: 'R', agent: 'reviewer', provider: 'acme', model: 'deep-2', reasoningEffort: 'high', instanceLabel: 'deep-2' },
  ]
  const ok = await post({ action: 'approve', choices: validChoices, revision: 'rev-1' })
  assert.equal(ok.status, 200)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].choices, validChoices)

  const invalidCases = [
    [[{ id: '../escape', provider: 'acme', model: 'fast-1' }], /safe ticket ID/],
    [[{ id: 'con', provider: 'acme', model: 'fast-1' }], /safe ticket ID/],
    [[{ id: 'R' }, { id: 'r', cloneOf: 'R' }], /Duplicate ticket ID/],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: 123 }], /cloneOf must be text/],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: '../bad' }], /cloneOf is not a safe ticket ID/],
    [[{ id: 'R-self', cloneOf: 'R-self' }], /cannot reference itself/],
    [
      [
        { id: 'R' },
        { id: 'R-2', cloneOf: 'R', provider: 'acme', model: 'fast-1' },
        { id: 'R-3', cloneOf: 'R-2', provider: 'acme', model: 'deep-2' },
      ],
      /cannot reference another clone/,
    ],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: 'R', instanceLabel: '   ' }], /instanceLabel/],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: 'R', provider: 'acme', model: '' }], /without a model/],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: 'R', provider: 'acme', model: 'missing-model' }], /missing-model/],
    [[{ id: 'R' }, { id: 'R-2', cloneOf: 'R', provider: 'acme', model: 'fast-1', reasoningEffort: 'high' }], /reasoning effort/],
  ]

  for (const [choices, pattern] of invalidCases) {
    const res = await post({ action: 'approve', choices })
    assert.equal(res.status, 400, JSON.stringify(choices))
    assert.match(await res.text(), pattern)
  }
  assert.equal(calls.length, 1, 'rejected requests must not invoke coordinator.approve')

  // Unavailable model catalog on a cloned choice returns 503.
  const offline = makeApprovalEndpoint(() => undefined)
  const offlineRes = await offline.post({
    action: 'approve',
    choices: [
      { id: 'R', model: '' },
      { id: 'R-2', cloneOf: 'R', provider: 'acme', model: 'fast-1' },
    ],
  })
  assert.equal(offlineRes.status, 503)
  assert.equal(offline.calls.length, 0)
})

test('tools/pre-execute reads readOnly from children/<childId>.json and enforces strict read-only tool allowlist', async (t) => {
  const repoDir = makeTempDir(t, 'dag-readonly-policy-')
  const { commonDir } = initGitRepo(repoDir)
  const childId = randomUUID()
  const writableId = randomUUID()
  const childrenDir = join(commonDir, 'dsh-agent-teams', 'children')
  mkdirSync(childrenDir, { recursive: true })
  writeFileSync(
    join(childrenDir, childId + '.json'),
    JSON.stringify({ runId: 'r-ro', parentId: 'root', id: 'REV', childId, lease: 'lease-ro', readOnly: true }),
  )
  writeFileSync(
    join(childrenDir, writableId + '.json'),
    JSON.stringify({ runId: 'r-ro', parentId: 'root', id: 'CODE', childId: writableId, lease: 'lease-code' }),
  )

  const h = makeHostHarness()
  let authStatus = 'authorized'
  h.controller.childAuthorization = async () => authStatus
  h.controller.workerActivity = async () => true

  const makeChildAgent = (id, label) => {
    const agent = { id, session: { header: { id, origin: 'subagent', parentSession: 'root', delegationDepth: 1, cwd: repoDir } } }
    h.logs.set(id, {
      inheritedEventCount: 0,
      session: { origin: 'subagent', parentSession: 'root' },
      events: [
        { type: 'subagent/descriptor', data: { label } },
        { type: 'working-directory/change', data: { cwd: repoDir } },
      ],
    })
    return agent
  }

  const roChild = makeChildAgent(childId, 'dsh-agent-teams/r-ro/REV#1')
  const codeChild = makeChildAgent(writableId, 'dsh-agent-teams/r-ro/CODE#1')
  const preExecute = h.events.get('tools/pre-execute')

  const allowedTools = [
    'read',
    'read_image',
    'glob',
    'grep',
    'web_search',
    'web_fetch',
    'dag_ask',
    'dag_reply',
    'dag_mailbox',
    'dag_artifact',
  ]
  for (const name of allowedTools) {
    const res = await preExecute({ agent: roChild, name }, async () => ({ kind: 'allow' }))
    assert.equal(res.kind, 'allow', 'read-only worker should allow ' + name)
  }

  const deniedTools = ['write', 'edit', 'pwsh', 'bash', 'subagent', 'subagent_fork', 'mcp_custom_mutate']
  for (const name of deniedTools) {
    let nextCalled = false
    const res = await preExecute({ agent: roChild, name }, async () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    assert.equal(res.kind, 'deny', 'read-only worker must deny ' + name)
    assert.equal(nextCalled, false)
    assert.match(res.reason, /Read-only DAG workers cannot modify files or execute shell commands/)
    assert.match(res.reason, /web_search, web_fetch/)
  }

  // Pre-DAG investigation subagent also allows web_search and web_fetch while blocking write/shell tools.
  const presetSubagent = h.tools.get('dag_preset_subagent')
  const invStart = await presetSubagent.execute(
    { preset: 'explorer', description: 'Lookup external docs', prompt: 'Search official docs' },
    { agent: h.root, signal: new AbortController().signal },
  )
  const invAgent = {
    id: invStart.subagentId,
    session: { header: { id: invStart.subagentId, origin: 'subagent', parentSession: 'root', delegationDepth: 1, cwd: repoDir } },
  }
  for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']) {
    const res = await preExecute({ agent: invAgent, name }, async () => ({ kind: 'allow' }))
    assert.equal(res.kind, 'allow', 'pre-DAG investigator should allow ' + name)
  }
  for (const name of ['write', 'edit', 'pwsh', 'bash', 'dag_run']) {
    const res = await preExecute({ agent: invAgent, name }, async () => ({ kind: 'allow' }))
    assert.equal(res.kind, 'deny', 'pre-DAG investigator must deny ' + name)
  }
  h.activations.at(-1).handle.resolve({ stopReason: 'completed', output: [] })

  // Writable DAG worker is still allowed to edit files and run shell commands, but cannot spawn subagents.
  for (const name of ['write', 'edit', 'pwsh', 'bash', 'run_code']) {
    const res = await preExecute({ agent: codeChild, name }, async () => ({ kind: 'allow' }))
    assert.equal(res.kind, 'allow', 'writable worker should allow ' + name)
  }
  const subagentDenied = await preExecute({ agent: codeChild, name: 'subagent' }, async () => ({ kind: 'allow' }))
  assert.equal(subagentDenied.kind, 'deny')
  assert.match(subagentDenied.reason, /cannot delegate/)

  // A retired read-only worker is fenced even for allowlisted read tools.
  authStatus = 'retired'
  const retiredRead = await preExecute({ agent: roChild, name: 'read' }, async () => ({ kind: 'allow' }))
  assert.equal(retiredRead.kind, 'deny')
  assert.match(retiredRead.reason, /no longer owns/)

  await h.close()
})

test('launch preserves up to 64 KiB output for read-only workers for report.md persistence while keeping code workers capped at 4096', async (t) => {
  const dir = makeTempDir(t, 'dag-launch-report-')
  const h = makeHostHarness()
  try {
    // 1. Read-only worker returning 12 KiB report (> 4096, <= 64 KiB): full output preserved.
    const longMarkdown = '# Review\n' + 'finding line\n'.repeat(1000) + 'TAIL_MARKER_12K'
    assert.ok(Buffer.byteLength(longMarkdown, 'utf8') > WORKER_REPORT_LIMIT)
    assert.ok(Buffer.byteLength(longMarkdown, 'utf8') < READ_ONLY_REPORT_LIMIT)

    const roId = randomUUID()
    const roHandle = await h.coordOpts.launch({
      parentId: 'root',
      childId: roId,
      cwd: dir,
      prompt: 'Review changes',
      readOnly: true,
      signal: new AbortController().signal,
      runId: 'r-ro',
      ticketId: 'REV',
      attempt: 1,
    })
    h.activations.at(-1).handle.resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: longMarkdown }],
    })
    const roResult = await roHandle.result
    assert.equal(roResult.ok, true)
    assert.equal(roResult.detail, longMarkdown)
    assert.equal(roResult.detailTruncated, undefined)

    // Verify RunStore.completeReadOnly persists the complete report.md artifact while bounding worker_report to 4096.
    const storeFile = join(dir, 'state.sqlite')
    const db = new RunStore(storeFile)
    try {
      const manifest = normalizeManifest(
        { spec_id: 'ro-report', tickets: [{ id: 'REV', title: 'Review', kind: 'review' }] },
        {},
      )
      db.init({
        runId: 'r-ro',
        parentId: 'root',
        repo: { root: dir, commonDir: join(dir, '.git') },
        ref: 'refs/heads/integration/r-ro',
        baseSha: 'c'.repeat(40),
        manifest,
        policyHash: 'p',
        mode: 'active',
      })
      const claimed = db.claim('REV', { baseSha: 'c'.repeat(40), childId: roId, path: join(dir, 'probe'), branch: null })
      assert.equal(
        db.completeReadOnly('REV', claimed.lease, {
          attempt: claimed.attempt,
          childId: roId,
          reviewedSha: 'c'.repeat(40),
          message: 'Read-only task completed',
          detail: roResult.detail,
          detailTruncated: roResult.detailTruncated,
          complete: true,
        }),
        true,
      )
      const [artMeta] = db.integratedArtifacts()
      assert.equal(artMeta.name, READ_ONLY_REPORT_ARTIFACT)
      const stored = db.artifact(artMeta.artifactId)
      const storedText = Buffer.from(stored.bytes).toString('utf8')
      assert.equal(storedText, longMarkdown)
      assert.ok(storedText.includes('TAIL_MARKER_12K'))
      const [summaryReport] = db.workerReports().get('REV')
      assert.equal(summaryReport.text.length, WORKER_REPORT_LIMIT)
      assert.equal(summaryReport.truncated, true)
    } finally {
      db.close()
    }

    // 2. Read-only worker returning > 64 KiB of multi-byte UTF-8: cleanly sliced <= 64 KiB with no broken code points.
    const hugeUtf8 = '审'.repeat(30000) // 90,000 bytes
    const roHugeId = randomUUID()
    const roHugeHandle = await h.coordOpts.launch({
      parentId: 'root',
      childId: roHugeId,
      cwd: dir,
      prompt: 'Audit all',
      readOnly: true,
      signal: new AbortController().signal,
      runId: 'r-ro',
      ticketId: 'REV2',
      attempt: 1,
    })
    h.activations.at(-1).handle.resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: hugeUtf8 }],
    })
    const roHugeResult = await roHugeHandle.result
    assert.equal(roHugeResult.ok, true)
    assert.equal(roHugeResult.detailTruncated, true)
    assert.ok(Buffer.byteLength(roHugeResult.detail, 'utf8') <= READ_ONLY_REPORT_LIMIT)
    assert.ok(Buffer.byteLength(roHugeResult.detail, 'utf8') >= READ_ONLY_REPORT_LIMIT - 3)
    assert.equal(roHugeResult.detail.includes('\uFFFD'), false)

    // 3. Regular code worker stays capped at 4096 chars.
    const codeId = randomUUID()
    const codeHandle = await h.coordOpts.launch({
      parentId: 'root',
      childId: codeId,
      cwd: dir,
      prompt: 'Implement',
      signal: new AbortController().signal,
      runId: 'r-code',
      ticketId: 'T1',
      attempt: 1,
    })
    h.activations.at(-1).handle.resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'x'.repeat(6000) }],
    })
    const codeResult = await codeHandle.result
    assert.equal(codeResult.ok, true)
    assert.equal(codeResult.detail.length, 4096)
    assert.equal(codeResult.detailTruncated, true)
  } finally {
    await h.close()
  }
})

test('captain prompts and dag_run/dag_add descriptions reflect per-session isolation, template-vs-worker model, read-only kinds, and multi-model fan-out', async () => {
  const h = makeHostHarness({
    maxWorkers: 12,
    agents: { ...builtinAgents, verifier: { ...builtinAgents.verifier, maxConcurrent: 1 } },
  })
  try {
    const sys = h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text()
    assert.match(sys, /per top-level (?:captain )?session/i)
    assert.match(sys, /verifier:\s*1/i)
    assert.match(sys, /maxConcurrent=1\/session/)
    assert.match(sys, /reusable role templates/i)
    assert.match(sys, /independent worker instance/i)
    assert.match(sys, /"review".*"audit".*"explore".*"readonly"/i)
    assert.match(sys, /report\.md/)
    assert.match(sys, /models:\s*\[\{/)
    assert.match(sys, /\+ 添加并行模型/)
    assert.match(sys, /downstream synthesis ticket/i)
    assert.match(sys, /"reviewer",\s*"auditor",\s*or\s*"explorer"\s*without files,\s*produces,\s*or\s*verify/i)
    assert.match(sys, /kind:\s*"code"/i)
    assert.match(sys, /web_search,\s*web_fetch/)
    assert.match(sys, /produces,\s*consumes,\s*context_inputs/)

    const runDesc = h.tools.get('dag_run').description
    assert.match(runDesc, /independently per top-level session/i)
    assert.match(runDesc, /preset template/i)
    assert.match(runDesc, /"review".*"audit".*"explore".*"readonly"/i)
    assert.match(runDesc, /models:/)
    assert.match(runDesc, /report\.md/)
    assert.match(runDesc, /produces,\s*consumes,\s*context_inputs/)
    assert.match(runDesc, /"reviewer",\s*"auditor",\s*or\s*"explorer".*default to read-only automatically/i)
    assert.match(runDesc, /web_search and web_fetch/i)

    const addDesc = h.tools.get('dag_add').description
    assert.match(addDesc, /kind/i)
    assert.match(addDesc, /models/i)
    assert.match(addDesc, /report\.md/)
    assert.match(addDesc, /top-level session/i)
    assert.match(addDesc, /web_search and web_fetch/i)

    const presetDesc = h.tools.get('dag_preset_subagent').description
    assert.match(presetDesc, /web_search,\s*web_fetch/)

    const step = h.events.get('agent/pre-step')
    const userMsg = { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '/dag 多模型审查代码' }] }
    const stepped = await step({ agent: h.root, messages: [userMsg], signal: new AbortController().signal }, async () => ({
      kind: 'enter',
      messages: [],
    }))
    const directive = stepped.messages.at(-1).content[0].text
    assert.match(directive, /reusable role templates/i)
    assert.match(directive, /review.*audit.*explore.*readonly/i)
    assert.match(directive, /per top-level session/i)
    assert.match(directive, /\+ 添加并行模型/)
    assert.match(directive, /synthesis ticket/i)
    assert.match(directive, /"reviewer"\|"auditor"\|"explorer"/)
    assert.match(directive, /web_search\/web_fetch/)
    assert.match(directive, /produces,\s*consumes,\s*context_inputs/)
  } finally {
    await h.close()
  }
})

test('POST /api/agent-teams.approve with cloneOf expands sibling workers end-to-end through Coordinator and RunCatalog.read', async (t) => {
  resetProviderCache()
  const root = makeTempDir(t, 'dag-approve-clone-e2e-')
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)

  const catalog = new RunCatalog(join(root, 'profile'))
  const agents = {
    reviewer: { name: '审查', description: '代码审查', instructions: 'Review.', provider: 'acme', model: 'fast-1', maxConcurrent: 0 },
    verifier: { name: '验收员', description: '验收', instructions: 'Verify.', provider: '', model: '', maxConcurrent: 1 },
  }
  const pending = []
  let onFirstLaunch
  const firstLaunched = new Promise((resolve) => {
    onFirstLaunch = resolve
  })
  const coordinator = new Coordinator({
    agents,
    requireApproval: true,
    maxWorkers: 1,
    rememberRun: (file, meta, startedAt) => catalog.remember(file, meta, startedAt),
    notify: async () => true,
    launch: async ({ childId, ticketId }) => {
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      pending.push({ childId, ticketId, resolveResult })
      onFirstLaunch()
      return { childId, messageId: 'm-' + ticketId, result, dispose: async () => {} }
    },
  })
  let route
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalog, coordinator, () => llm)

  try {
    await coordinator.start({
      cwd: repoDir,
      parentId: 'captain-e2e',
      runId: 'e2e-clone',
      manifest: {
        spec_id: 'e2e-clone',
        tickets: [
          { id: 'R', title: 'Review change', kind: 'review', agent: 'reviewer' },
          { id: 'S', title: 'Synthesize', kind: 'review', agent: 'reviewer', depends_on: ['R'] },
        ],
      },
    })

    const staged = catalog.read(coordinator, null, 'captain-e2e').selected
    assert.equal(staged.mode, 'staged')
    assert.deepEqual(staged.tickets.find((x) => x.id === 'R').waitReason, { kind: 'plan-approval' })

    const res = await route.fetch(
      new Request('http://localhost' + route.path, {
        method: 'POST',
        headers: approvalHeaders,
        body: JSON.stringify({
          key: staged.key,
          action: 'approve',
          revision: staged.revision,
          choices: [
            { id: 'R', agent: 'reviewer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
            {
              id: 'R-deep',
              cloneOf: 'R',
              agent: 'reviewer',
              provider: 'acme',
              model: 'deep-2',
              reasoningEffort: 'high',
              instanceLabel: 'deep-2',
            },
            { id: 'S', agent: 'reviewer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
          ],
        }),
      }),
    )
    assert.equal(res.status, 200)
    const approved = await res.json()
    assert.equal(approved.mode, 'active')
    assert.deepEqual(
      approved.tickets.map((x) => x.id),
      ['R', 'R-deep', 'S'],
    )
    assert.deepEqual(approved.tickets.find((x) => x.id === 'S').dependsOn, ['R', 'R-deep'])

    // Wait for the first sibling to launch under maxWorkers=1 so the second sibling shows session-capacity waitReason.
    await firstLaunched
    assert.equal(pending.length, 1)

    const live = catalog.read(coordinator, staged.key, 'captain-e2e').selected
    assert.equal(live.concurrency.sessionActive, 1)
    assert.equal(live.concurrency.sessionLimit, 1)
    assert.equal(live.presets.find((p) => p.id === 'verifier').maxConcurrent, 1)
    const byId = new Map(live.tickets.map((x) => [x.id, x]))
    assert.equal(byId.get('R').fanoutFrom, 'R')
    assert.equal(byId.get('R-deep').fanoutFrom, 'R')
    assert.equal(byId.get('R-deep').instanceLabel, 'deep-2')
    assert.equal(byId.get('R-deep').kind, 'review')
    assert.equal(byId.get('R-deep').readOnly, true)
    assert.deepEqual(byId.get('R-deep').waitReason, { kind: 'session-capacity', active: 1, limit: 1 })
    assert.deepEqual(byId.get('S').waitReason, { kind: 'dependencies', done: 0, total: 2 })
  } finally {
    for (const p of pending) p.resolveResult({ ok: false, detail: 'cancelled' })
    await coordinator.close()
  }
})

function mockNativePresetRegistry({ brokenId } = {}) {
  const definitions = new Map()
  return {
    definitions,
    async register(definition) {
      assert.equal(definitions.has(definition.id), false)
      definitions.set(definition.id, definition)
      return async () => { definitions.delete(definition.id) }
    },
    async resolve(id) {
      assert.ok(definitions.has(id), 'preset must exist before selection')
      return id === brokenId ? { id, broken: 'native composition unavailable' } : { id }
    },
  }
}

test('PTC parent dispatches a read-only worker with a native allowlisted preset', async (t) => {
  const dir = makeTempDir(t, 'dag-ptc-native-ro-')
  const registry = mockNativePresetRegistry()
  const h = makeHostHarness({ agentPresets: registry })
  h.root.session.header.agentPreset = 'ptc'
  try {
    const handle = await h.coordOpts.launch({
      parentId: 'root', childId: randomUUID(), cwd: dir, prompt: 'Inspect files',
      readOnly: true, signal: new AbortController().signal, runId: 'r-ptc', ticketId: 'REV', attempt: 1,
    })
    const spec = h.activations.at(-1)
    spec.handle.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'review done' }] })
    await handle.result
    assert.equal(spec.agentPreset, 'dsh-agent-teams-readonly-worker')
    const definition = registry.definitions.get(spec.agentPreset)
    const native = definition.plugins.find(row => row.name === '@deepseek-ai/dsh-tool-registry-native')
    assert.deepEqual(native.config.allow, ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'dag_ask', 'dag_reply', 'dag_mailbox', 'dag_artifact'])
    assert.equal(definition.plugins.some(row => row.name.includes('registry-ptc')), false)
    const fileTools = definition.plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs')
    assert.equal(fileTools.config.write, false)
    assert.equal(fileTools.config.edit, false)
    assert.equal(fileTools.config.applyPatch, false)
    const ordinary = await h.coordOpts.launch({
      parentId: 'root', childId: randomUUID(), cwd: dir, prompt: 'Implement changes',
      readOnly: false, signal: new AbortController().signal, runId: 'r-ptc', ticketId: 'CODE', attempt: 1,
    })
    const code = h.activations.at(-1)
    code.handle.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    await ordinary.result
    assert.equal(Object.hasOwn(code, 'agentPreset'), false, 'code worker must inherit the parent preset')
  } finally {
    const dispose = await h.close()
    if (typeof dispose === 'function') await dispose()
  }
  assert.equal(registry.definitions.size, 0, 'preset leases must be released on disposal')
})

test('pre-DAG investigator selects native tools without DAG communication or execution tools', async () => {
  const registry = mockNativePresetRegistry()
  const h = makeHostHarness({ agentPresets: registry })
  h.root.session.header.agentPreset = 'ptc'
  try {
    await h.tools.get('dag_preset_subagent').execute(
      { preset: 'explorer', description: 'Inspect source', prompt: 'Locate the relevant file' },
      { agent: h.root, signal: new AbortController().signal },
    )
    const spec = h.activations.at(-1)
    spec.handle.resolve({ stopReason: 'completed', output: [] })
    assert.equal(spec.agentPreset, 'dsh-agent-teams-readonly-investigation')
    const definition = registry.definitions.get(spec.agentPreset)
    const native = definition.plugins.find(row => row.name === '@deepseek-ai/dsh-tool-registry-native')
    assert.deepEqual(native.config.allow, ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch'])
  } finally {
    const dispose = await h.close()
    if (typeof dispose === 'function') await dispose()
  }
})

test('a broken read-only native composition fails before launching a worker', async (t) => {
  const dir = makeTempDir(t, 'dag-ptc-native-broken-')
  const h = makeHostHarness({ agentPresets: mockNativePresetRegistry({ brokenId: 'dsh-agent-teams-readonly-worker' }) })
  try {
    await assert.rejects(h.coordOpts.launch({
      parentId: 'root', childId: randomUUID(), cwd: dir, prompt: 'Read files',
      readOnly: true, signal: new AbortController().signal, runId: 'r-ptc', ticketId: 'REV', attempt: 1,
    }), /native read-only preset|read-only native preset/i)
    assert.equal(h.activations.length, 0)
  } finally {
    for (const activation of h.activations) activation.handle.resolve({ stopReason: 'completed', output: [] })
    const dispose = await h.close()
    if (typeof dispose === 'function') await dispose()
  }
})

test('native preset registration is shared even through different context service facades', async () => {
  const { createReadOnlyPresets } = await import('../src/readonly-presets.mjs')
  const registry = mockNativePresetRegistry()
  const facade = () => ({ register: registry.register, resolve: registry.resolve })
  const ctx = { get: () => facade(), inject: (_services, callback) => callback({ get: () => facade() }) }
  const presets = createReadOnlyPresets(ctx, { worker: ['read'], investigation: ['read'] })
  try {
    assert.deepEqual(await presets.options('worker'), { agentPreset: 'dsh-agent-teams-readonly-worker' })
    assert.deepEqual(await presets.options('investigation'), { agentPreset: 'dsh-agent-teams-readonly-investigation' })
    assert.equal(registry.definitions.size, 2)
  } finally { await presets.dispose() }
  assert.equal(registry.definitions.size, 0)
})

test('a legacy read-only PTC worker rejects the next model step after the wrapper is denied', async (t) => {
  const dir = makeTempDir(t, 'dag-legacy-ptc-')
  const h = makeHostHarness()
  const id = randomUUID()
  try {
    const handle = await h.coordOpts.launch({
      parentId: 'root', childId: id, cwd: dir, prompt: 'Read files', readOnly: true,
      signal: new AbortController().signal, runId: 'r-legacy', ticketId: 'REV', attempt: 1,
    })
    const child = { id, session: { header: { id, origin: 'subagent', parentSession: 'root', delegationDepth: 1, cwd: dir } } }
    h.logs.set(id, { inheritedEventCount: 0, session: child.session.header, events: [{ type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r-legacy/REV#1' } }] })
    const denied = await h.events.get('tools/pre-execute')({ agent: child, name: 'run_code' }, async () => ({ kind: 'allow' }))
    assert.equal(denied.kind, 'deny')
    const decision = await h.events.get('agent/pre-step')({ agent: child, messages: [], turn: 1, step: 2 }, async () => ({ kind: 'enter' }))
    assert.equal(decision.kind, 'reject')
    assert.match(denied.reason, /retry.*native read-only preset/i)
    h.activations.at(-1).handle.resolve({ stopReason: 'completed', output: [] })
    await handle.result
  } finally {
    for (const activation of h.activations) activation.handle.resolve({ stopReason: 'completed', output: [] })
    const dispose = await h.close()
    if (typeof dispose === 'function') await dispose()
  }
})
