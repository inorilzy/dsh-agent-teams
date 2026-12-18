import test from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { EventEmitter, once } from 'node:events'
import { importTickets, mergeImportedManifest } from '../src/tracker.mjs'
import { normalizeManifest } from '../src/store.mjs'
import { Coordinator } from '../src/coordinator.mjs'
import { builtinAgents } from '../src/agents.mjs'

const exec = promisify(execFile)
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, env })).stdout.trim()
}
const timeScale = process.platform === 'win32' ? 3 : 1
const limit = (ms) => ms * timeScale

test('dag_import omits spec.body when tickets exist and mergeImportedManifest inherits full bodies verbatim', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-merge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.scratch/demo/issues'), { recursive: true })
  await writeFile(join(root, '.scratch/demo/spec.md'), '# Demo Spec\n\n' + 'Very long spec text.\n'.repeat(200))
  await writeFile(
    join(root, '.scratch/demo/issues/01-core.md'),
    '# 01: Core Engine\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\nDetailed core requirements.\n\n## Acceptance criteria\n\n- [ ] Core passes unit tests\n',
  )
  await writeFile(
    join(root, '.scratch/demo/issues/02-verify.md'),
    '# 02: Acceptance\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n\nRun real browser and screenshot.\n\n## Acceptance criteria\n\n- [ ] Capture 3 screenshots\n- [ ] Inspect with read_image\n',
  )

  const imported = await importTickets({ cwd: root, spec: '.scratch/demo' })
  assert.equal(imported.dependencyMode, 'declared')
  assert.equal(imported.spec.body, undefined)
  assert.equal(imported.spec.id, 'demo')
  assert.equal(Object.hasOwn(imported.manifest, 'max_workers'), false)
  assert.equal(Object.hasOwn(imported.manifest, 'maxWorkers'), false)

  const withoutCap = mergeImportedManifest(imported, {
    import_from: '.scratch/demo',
    tickets: [{ id: 'T01', agent: 'architect', files: ['src/core.js'] }],
  })
  assert.equal(Object.hasOwn(withoutCap, 'max_workers'), false)
  assert.equal(Object.hasOwn(withoutCap, 'maxWorkers'), false)
  assert.equal(withoutCap.spec_id, 'demo')
  assert.deepEqual(withoutCap.tickets[1].depends_on, ['T01'])

  const merged = mergeImportedManifest(imported, {
    import_from: '.scratch/demo',
    max_workers: 4,
    checks: { unit: [['node', '--test']] },
    tickets: [
      { id: 'T01', agent: 'architect', verify: ['unit'], files: ['src/core.js'] },
      { id: 'T02', agent: 'verifier', verify: [], files: ['docs/acceptance/demo.md'], prompt_append: 'Extra note.' },
    ],
  })

  assert.equal(merged.import_from, undefined)
  assert.equal(merged.spec_id, 'demo')
  assert.equal(merged.max_workers, 4)
  assert.equal(merged.tickets.length, 2)
  assert.equal(merged.tickets[0].title, 'Core Engine')
  assert.match(merged.tickets[0].prompt, /Detailed core requirements\./)
  assert.deepEqual(merged.tickets[0].acceptance, ['Core passes unit tests'])
  assert.deepEqual(merged.tickets[0].depends_on, [])
  assert.equal(merged.tickets[0].agent, 'architect')
  assert.deepEqual(merged.tickets[0].files, ['src/core.js'])
  assert.equal(merged.tickets[0].source.kind, 'local')

  assert.equal(merged.tickets[1].title, 'Acceptance')
  assert.match(merged.tickets[1].prompt, /Run real browser and screenshot\.[\s\S]*Extra note\./)
  assert.deepEqual(merged.tickets[1].acceptance, ['Capture 3 screenshots', 'Inspect with read_image'])
  assert.deepEqual(merged.tickets[1].depends_on, ['T01'])
  assert.equal(merged.tickets[1].agent, 'verifier')

  // Must refuse altering declared dependencies or naming unknown ticket IDs.
  assert.throws(
    () => mergeImportedManifest(imported, { tickets: [{ id: 'T02', depends_on: [] }] }),
    /Cannot override declared depends_on/,
  )
  assert.throws(
    () => mergeImportedManifest(imported, { tickets: [{ id: 'T99', agent: 'implementer' }] }),
    /unknown imported ticket id/,
  )

  const normalized = normalizeManifest(merged, {}, builtinAgents)
  assert.equal(normalized.specId, 'demo')
  assert.equal(normalized.maxWorkers, 4)
  assert.deepEqual(normalized.tickets[1].dependsOn, ['T01'])
})

test('mergeImportedManifest preserves kind, route, models, produces, consumes, and camelCase contextInputs alongside snake_case context_inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-merge-overrides-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.scratch/ro-demo/issues'), { recursive: true })
  await writeFile(join(root, '.scratch/ro-demo/spec.md'), '# Read-Only Fanout Spec\n')
  await writeFile(
    join(root, '.scratch/ro-demo/issues/01-produce.md'),
    '# 01: Produce Schema\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\nGenerate schema artifact.\n',
  )
  await writeFile(
    join(root, '.scratch/ro-demo/issues/02-review.md'),
    '# 02: Multi-Model Review\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n\nReview schema across models.\n',
  )
  await writeFile(
    join(root, '.scratch/ro-demo/issues/03-synth.md'),
    '# 03: Synthesis\n\n**Blocked by:** 02\n\n**Status:** ready-for-agent\n\nSynthesize review reports.\n',
  )

  const imported = await importTickets({ cwd: root, spec: '.scratch/ro-demo' })
  const merged = mergeImportedManifest(imported, {
    import_from: '.scratch/ro-demo',
    tickets: [
      {
        id: 'T01',
        agent: 'architect',
        route: { provider: 'acme', model: 'arch-1', reasoningEffort: 'high' },
        files: ['src/schema.mjs'],
        produces: ['schema.json'],
      },
      {
        id: 'T02',
        agent: 'reviewer',
        kind: 'review',
        models: [
          { id: 'T02-a', provider: 'acme', model: 'rev-a' },
          { id: 'T02-b', provider: 'acme', model: 'rev-b', reasoningEffort: 'medium' },
        ],
        consumes: ['schema.json'],
        contextInputs: { inputs: [{ ticketId: 'T01', kind: 'artifact', name: 'schema.json' }] },
      },
      {
        id: 'T03',
        agent: 'explorer',
        kind: 'explore',
        consumes: ['report.md'],
        context_inputs: { inputs: [{ ticketId: 'T02', kind: 'artifact', name: 'report.md' }] },
      },
    ],
  })

  assert.deepEqual(merged.tickets[0].route, { provider: 'acme', model: 'arch-1', reasoningEffort: 'high' })
  assert.deepEqual(merged.tickets[0].produces, ['schema.json'])
  assert.equal(merged.tickets[1].kind, 'review')
  assert.equal(merged.tickets[1].models.length, 2)
  assert.deepEqual(merged.tickets[1].consumes, ['schema.json'])
  assert.deepEqual(merged.tickets[1].contextInputs, {
    inputs: [{ ticketId: 'T01', kind: 'artifact', name: 'schema.json' }],
  })
  assert.equal(merged.tickets[2].kind, 'explore')
  assert.deepEqual(merged.tickets[2].context_inputs, {
    inputs: [{ ticketId: 'T02', kind: 'artifact', name: 'report.md' }],
  })

  const normalized = normalizeManifest(merged, {}, builtinAgents)
  const byId = new Map(normalized.tickets.map((tk) => [tk.id, tk]))
  assert.deepEqual(byId.get('T01').route, { provider: 'acme', model: 'arch-1', reasoningEffort: 'high' })
  assert.deepEqual(byId.get('T01').produces, ['schema.json'])
  assert.equal(byId.get('T02-a').kind, 'review')
  assert.equal(byId.get('T02-b').kind, 'review')
  assert.deepEqual(byId.get('T02-a').consumes, ['schema.json'])
  assert.equal(byId.get('T02-a').contextInputs.inputs[0].name, 'schema.json')
  assert.deepEqual(byId.get('T03').dependsOn, ['T02-a', 'T02-b'])
  assert.deepEqual(
    byId.get('T03').contextInputs.inputs.map((inp) => inp.ticketId),
    ['T02-a', 'T02-b'],
  )
})

test('normalizeManifest reports a clear error when spec_id is missing', () => {
  assert.throws(
    () => normalizeManifest({ tickets: [{ id: 't1', title: 'A', prompt: 'Do A' }] }),
    /manifest\.spec_id is required/,
  )
})

test('dag_run resolves both import_from and local manifest file paths via host tool', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-host-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.scratch/app/issues'), { recursive: true })
  await writeFile(join(root, '.scratch/app/spec.md'), '# App Spec\n')
  await writeFile(
    join(root, '.scratch/app/issues/01-build.md'),
    '# 01: Build\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\nFull build prompt.\n\n- [ ] Builds cleanly\n',
  )
  await writeFile(
    join(root, '.scratch/app/manifest.json'),
    JSON.stringify({
      import_from: '.scratch/app',
      tickets: [{ id: 'T01', agent: 'implementer', files: ['src/app.js'] }],
    }),
  )

  const definitions = new Map(
    Object.entries({
      '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
      '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
      '@deepseek-ai/schemastery':
        'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
      './coordinator.mjs':
        'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-test-coord-import")](options) } }',
    }),
  )
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (definitions.has(specifier) && context.parentURL?.includes('/src/index.mjs')) {
        return {
          url: 'data:text/javascript,' + encodeURIComponent(definitions.get(specifier)),
          shortCircuit: true,
        }
      }
      return next(specifier, context)
    },
  })
  const { apply } = await import('../src/index.mjs?import-test=' + Date.now())
  hook.deregister()

  const started = []
  globalThis[Symbol.for('dag-test-coord-import')] = () => ({
    start: async (req) => {
      started.push(req)
      return { runId: 'r-test', mode: 'staged' }
    },
    close: async () => {},
  })

  const tools = new Map()
  const rootAgent = { id: 'root', session: { header: { id: 'root' } } }
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool), guard() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    agents: { get: (id) => (id === 'root' ? rootAgent : undefined), list: () => [rootAgent] },
    workingDirectory: { ensure: async () => root },
    sessionQuery: { readSession: async () => ({ session: rootAgent.session.header, inheritedEventCount: 0, events: [] }) },
    sessionPersistence: { listSessions: async () => [] },
    sessions: { flush: async () => true },
    subagents: {},
    logger: { warn() {} },
    on() {},
    effect() {},
    get() {},
  }
  apply(ctx, {})

  const runTool = tools.get('dag_run')
  const out = await runTool.execute({ manifest: '.scratch/app/manifest.json' }, { agent: rootAgent, signal: new AbortController().signal })
  assert.equal(started.length, 1)
  assert.equal(started[0].manifest.spec_id, 'app')
  assert.equal(Object.hasOwn(started[0].manifest, 'max_workers'), false)
  assert.equal(Object.hasOwn(started[0].manifest, 'maxWorkers'), false)
  assert.equal(started[0].manifest.tickets[0].id, 'T01')
  assert.equal(started[0].manifest.tickets.length, 2)
  assert.equal(started[0].manifest.tickets[1].finalVerifier, true)
  assert.equal(started[0].manifest.tickets[1].agent, 'verifier')
  assert.deepEqual(started[0].manifest.tickets[1].dependsOn, ['T01'])
  assert.match(started[0].manifest.tickets[0].prompt, /Full build prompt\./)
  assert.equal(started[0].manifest.tickets[0].agent, 'implementer')
  assert.deepEqual(started[0].manifest.tickets[0].files, ['src/app.js'])
  assert.equal(Object.hasOwn(out, 'warnings'), false)

  await runTool.execute(
    { manifest: { import_from: '.scratch/app', max_workers: 3, tickets: [{ id: 'T01', agent: 'implementer' }] } },
    { agent: rootAgent, signal: new AbortController().signal },
  )
  assert.equal(started.length, 2)
  assert.equal(started[1].manifest.max_workers, 3)
})

test('dag_run with import_from surfaces truncation warnings from an oversized spec', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-host-import-big-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const big = '# 大需求\n\n' + '需求说明。'.repeat(8000)
  assert.ok(Buffer.byteLength(big, 'utf8') > 64 * 1024)
  await mkdir(join(root, '.scratch/big/issues'), { recursive: true })
  await writeFile(join(root, '.scratch/big/spec.md'), big)
  await writeFile(
    join(root, '.scratch/big/issues/01-a.md'),
    '# 01: A\n\n**What to build:** A\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n',
  )

  const definitions = new Map(
    Object.entries({
      '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
      '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
      '@deepseek-ai/schemastery':
        'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
      './coordinator.mjs':
        'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-test-coord-import-big")](options) } }',
    }),
  )
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (definitions.has(specifier) && context.parentURL?.includes('/src/index.mjs')) {
        return {
          url: 'data:text/javascript,' + encodeURIComponent(definitions.get(specifier)),
          shortCircuit: true,
        }
      }
      return next(specifier, context)
    },
  })
  const { apply } = await import('../src/index.mjs?import-test-big=' + Date.now())
  hook.deregister()

  globalThis[Symbol.for('dag-test-coord-import-big')] = () => ({
    start: async () => ({ runId: 'r-big', mode: 'staged' }),
    close: async () => {},
  })

  const tools = new Map()
  const rootAgent = { id: 'root', session: { header: { id: 'root' } } }
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool), guard() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    agents: { get: (id) => (id === 'root' ? rootAgent : undefined), list: () => [rootAgent] },
    workingDirectory: { ensure: async () => root },
    sessionQuery: { readSession: async () => ({ session: rootAgent.session.header, inheritedEventCount: 0, events: [] }) },
    sessionPersistence: { listSessions: async () => [] },
    sessions: { flush: async () => true },
    subagents: {},
    logger: { warn() {} },
    on() {},
    effect() {},
    get() {},
  }
  apply(ctx, {})

  const execOpts = { agent: rootAgent, signal: new AbortController().signal }
  const imported = await tools.get('dag_import').execute({ spec: '.scratch/big' }, execOpts)
  assert.ok(Array.isArray(imported.warnings))
  const importWarning = imported.warnings.find((w) => /over the 64 KiB snapshot limit/.test(w))
  assert.equal(typeof importWarning, 'string')

  const out = await tools.get('dag_run').execute(
    { manifest: { import_from: '.scratch/big' } },
    { agent: rootAgent, signal: new AbortController().signal },
  )
  assert.ok(Array.isArray(out.warnings) && out.warnings.length)
  assert.ok(out.warnings.includes(importWarning))
  const runWarning = out.warnings.find((w) => /over the 64 KiB snapshot limit/.test(w))
  assert.strictEqual(runWarning, importWarning)
})

test('coordinator injects main-repo acceptance artifact dir into verifier prompt and names integration branch on completion', { timeout: limit(60_000) }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-verifier-prompt-'))
  let coord
  t.after(async () => {
    try { await coord?.close() } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
  })
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')

  const realCwd = await realpath(cwd)
  const prompts = new Map()
  const completionEvents = new EventEmitter()
  const completed = once(completionEvents, 'integrated', { signal: t.signal })
  void completed.catch(() => {})
  coord = new Coordinator({
    checks: {},
    agents: builtinAgents,
    requireApproval: false,
    autoCleanup: true,
    launch: async (job) => {
      prompts.set(job.ticketId, job.prompt)
      return {
        childId: job.childId,
        dispose: async () => {},
        result: (async () => {
          await writeFile(join(job.cwd, job.ticketId + '.txt'), 'ok')
          await git(job.cwd, 'add', '--', job.ticketId + '.txt')
          const trailers = [
            'DAG-Run: ' + job.runId,
            'DAG-Ticket: ' + job.ticketId,
            'DAG-Attempt: ' + job.attempt,
            'DAG-Complete: yes',
          ].join('\n')
          await git(job.cwd, 'commit', '-qm', 'Finish ' + job.ticketId, '-m', trailers)
          return { ok: true, detail: 'done' }
        })(),
      }
    },
    notify: async (n) => {
      if (/All tickets integrated/.test(n.text)) completionEvents.emit('integrated', n.text)
      return true
    },
    sessionDone: async () => true,
  })

  const started = await coord.start({
    cwd,
    parentId: 'cap',
    runId: 'verify-run',
    manifest: {
      spec_id: 'my-app',
      tickets: [
        { id: 'T01', title: 'Impl', prompt: 'Write feature', agent: 'implementer', verify: [] },
        { id: 'T02', title: 'Accept', prompt: 'Verify live UI', depends_on: ['T01'], agent: 'verifier', verify: [] },
      ],
    },
  })
  assert.equal(started.runId, 'verify-run')

  const [completion] = await completed

  const implPrompt = prompts.get('T01')
  const verifierPrompt = prompts.get('T02')
  assert.match(implPrompt, new RegExp('Main repository root: ' + realCwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(implPrompt, /Non-committed acceptance artifacts/)

  const expectedArtifactDir = join(realCwd, '.scratch', 'my-app', 'acceptance')
  assert.match(verifierPrompt, new RegExp('Main repository root: ' + realCwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(
    verifierPrompt,
    new RegExp('Non-committed acceptance artifacts[\\s\\S]*' + expectedArtifactDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  )

  assert.match(completion, /Integration branch: integration\/verify-run/)
  assert.ok(completion.includes('git merge --ff-only ' + await git(cwd, 'rev-parse', 'integration/verify-run')))
})
