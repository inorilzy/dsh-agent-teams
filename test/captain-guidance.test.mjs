import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { builtinAgents } from '../src/agents.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

const definitions = new Map(
  Object.entries({
    '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
    '@deepseek-ai/dsh-llm': 'export const createUserMessage = value => ({id: "msg", ...value})',
    '@deepseek-ai/schemastery':
      'const schema = new Proxy({}, {get: () => () => schema}); export default schema',
    './coordinator.mjs':
      'export class Coordinator { constructor(options) { return globalThis[Symbol.for("dag-guidance-test-coordinator")](options) } }',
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

function makeHarness(extraConfig = {}, { onAdd, onStart } = {}) {
  const calls = []
  const roster = new Map()
  const tools = new Map()
  const events = new Map()
  const sections = []
  let cleanup

  const controller = {}
  for (const action of ['start', 'attach', 'status', 'pause', 'resume', 'retry', 'stop', 'cancel', 'cleanup', 'add', 'ask', 'reply', 'mailbox', 'close']) {
    controller[action] = async (request) => {
      calls.push([action, request])
      if (action === 'add' && onAdd) return onAdd(request)
      if (action === 'start' && onStart) return onStart(request)
      return { action }
    }
  }
  controller.workerActivity = async () => true
  globalThis[Symbol.for('dag-guidance-test-coordinator')] = () => controller

  const rootAgent = {
    id: 'root',
    session: { header: { id: 'root' } },
    followup() {},
  }
  roster.set(rootAgent.id, rootAgent)

  const ctx = {
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: (fn) => events.set('guard', fn),
    },
    systemPrompt: {
      section: (section) => sections.push(section),
      getSectionOrder: () => 1,
    },
    agents: { get: (id) => roster.get(id), list: () => [...roster.values()] },
    workingDirectory: { ensure: async () => '/repo' },
    sessions: { flush: async () => true },
    sessionQuery: { readSession: async () => ({ session: rootAgent.session.header, inheritedEventCount: 0, events: [] }) },
    subagents: {},
    logger: { warn() {} },
    get: () => undefined,
    on: (name, fn) => events.set(name, fn),
    effect: (start) => {
      cleanup = start()
    },
  }

  apply(ctx, { agents: builtinAgents, ...extraConfig })

  const invoke = (key, args) =>
    tools.get(key).execute(args, { agent: rootAgent, signal: new AbortController().signal })

  return {
    root: rootAgent,
    calls,
    tools,
    events,
    sections,
    invoke,
    close: async () => {
      if (cleanup) await cleanup()
    },
  }
}

test('captainSection documents ticket categories, dag_add auto-supersede, and early warnings', async () => {
  const h = makeHarness()
  try {
    const sys = h.sections.find((s) => s.name === 'tool:dsh-agent-teams').text()

    // 3 ticket categories
    assert.match(sys, /pure read-only \(no shell\)/i)
    assert.match(sys, /non-final agent "verifier"/i)
    assert.match(sys, /final_verifier:\s*false/i)
    assert.match(sys, /DAG-Outcome:\s*no_changes/)
    assert.match(sys, /repo-modifying code\/doc tickets/i)
    assert.match(sys, /DAG-Outcome:\s*done/)
    assert.match(sys, /no_changes.*NEEDS_ATTENTION/i)

    // Declarative auto-supersede via dag_add
    assert.match(sys, /supersedes:\s*\["<failed-leaf-id>"\]/)
    assert.match(sys, /supersede_reason/)
    assert.match(sys, /mode:\s*"auto"/)
    assert.match(sys, /ticket_supersede_skipped/)
    assert.match(sys, /manual dashboard supersede.*fallback/i)
    assert.match(sys, /never skips finalVerifier or reviewGate/i)

    // Early non-blocking warnings
    assert.match(sys, /non-blocking `warnings`/i)
  } finally {
    await h.close()
  }
})

test('/dag command directive documents ticket categories, dag_add supersedes, and early warnings', async () => {
  const h = makeHarness()
  try {
    const step = h.events.get('agent/pre-step')
    const run = async (text) => {
      const msg = { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text }] }
      const out = await step({ agent: h.root, messages: [msg], signal: new AbortController().signal }, async () => ({
        kind: 'enter',
        messages: [],
      }))
      return out.messages.at(-1).content[0].text
    }

    const dagDirective = await run('/dag 修复并验证日志模块')
    assert.match(dagDirective, /pure read-only \(no shell\)/i)
    assert.match(dagDirective, /non-final agent:"verifier"/i)
    assert.match(dagDirective, /final_verifier:\s*false/i)
    assert.match(dagDirective, /DAG-Outcome:\s*no_changes/)
    assert.match(dagDirective, /repo-modifying code\/doc tickets/i)
    assert.match(dagDirective, /DAG-Outcome:\s*done/)
    assert.match(dagDirective, /no_changes.*NEEDS_ATTENTION/i)
    assert.match(dagDirective, /non-blocking warnings/i)
    assert.match(dagDirective, /supersedes:\s*\["<failed-leaf-id>"\]/)
    assert.match(dagDirective, /supersede_reason/)
    assert.match(dagDirective, /mode:\s*"auto"/)
    assert.match(dagDirective, /manual dashboard supersede.*fallback/i)
    assert.match(dagDirective, /never skipping finalVerifier or reviewGate/i)

    const tplDirective = await run('/dag template fix 修复日志异常')
    assert.match(tplDirective, /non-blocking warnings/i)
    assert.match(tplDirective, /supersedes\/supersede_reason/)
  } finally {
    await h.close()
  }
})

test('dag_run and dag_add descriptions document ticket categories, auto-supersede, and early warnings', async () => {
  const h = makeHarness()
  try {
    const runDesc = h.tools.get('dag_run').description
    assert.match(runDesc, /non-editing work without shell/i)
    assert.match(runDesc, /non-final agent:\s*"verifier"/i)
    assert.match(runDesc, /final_verifier:\s*false/i)
    assert.match(runDesc, /DAG-Outcome:\s*no_changes/)
    assert.match(runDesc, /Repo-modifying code\/doc tickets/i)
    assert.match(runDesc, /DAG-Outcome:\s*done/)
    assert.match(runDesc, /declaring no_changes enters NEEDS_ATTENTION/i)
    assert.match(runDesc, /non-blocking warnings/i)
    assert.match(runDesc, /supersedes.*dag_add/i)

    const addTool = h.tools.get('dag_add')
    const addDesc = addTool.description
    assert.match(addDesc, /non-final agent:\s*"verifier"/i)
    assert.match(addDesc, /DAG-Outcome:\s*no_changes/)
    assert.match(addDesc, /repo-modifying code\/doc tickets/i)
    assert.match(addDesc, /DAG-Outcome:\s*done/)
    assert.match(addDesc, /no_changes enters NEEDS_ATTENTION/i)
    assert.match(addDesc, /supersedes:\s*\["<failed-leaf-id>"\]/)
    assert.match(addDesc, /supersede_reason/)
    assert.match(addDesc, /supersedeReason/)
    assert.match(addDesc, /mode:\s*"auto"/)
    assert.match(addDesc, /ticket_supersede_skipped/)
    assert.match(addDesc, /manual dashboard supersede.*fallback/i)
    assert.match(addDesc, /never skips finalVerifier or reviewGate/i)
    assert.match(addDesc, /non-blocking warnings/i)
    assert.match(addTool.parameters.tickets.description, /supersedes/)
    assert.match(addTool.parameters.tickets.description, /supersede_reason/)
  } finally {
    await h.close()
  }
})

test('dag_add handler forwards supersedes/supersede_reason/supersedeReason verbatim and passes through warnings', async () => {
  const sampleWarnings = [
    { ticketId: 'R1', code: 'code_ticket_missing_scope', message: 'Code ticket omits files, produces, and verify.' },
  ]
  const h = makeHarness({}, {
    onAdd: (request) => ({
      runId: request.runId,
      added: request.tickets.map((t) => t.id),
      ...(request.tickets.some((t) => t.id === 'R1') ? { warnings: sampleWarnings } : {}),
    }),
    onStart: (request) => ({
      runId: request.runId ?? 'r1',
      mode: 'staged',
      warnings: sampleWarnings,
    }),
  })
  try {
    const arrayPayload = [
      {
        id: 'R1',
        title: 'Re-verify after fix',
        agent: 'verifier',
        supersedes: ['OLD1', 'OLD2'],
        supersede_reason: 'Superseded after fix landed',
      },
    ]
    const out1 = await h.invoke('dag_add', { runId: 'run-1', tickets: arrayPayload })
    assert.deepEqual(h.calls.at(-1), [
      'add',
      { cwd: '/repo', parentId: 'root', runId: 'run-1', tickets: arrayPayload },
    ])
    assert.deepEqual(out1.warnings, sampleWarnings)

    const jsonPayload = [
      {
        id: 'R2',
        title: 'Replacement with camelCase reason',
        agent: 'implementer',
        files: ['src/a.mjs'],
        supersedes: ['OLD3'],
        supersedeReason: 'CamelCase alias preserved',
      },
    ]
    const out2 = await h.invoke('dag_add', { runId: 'run-1', tickets: JSON.stringify(jsonPayload) })
    assert.deepEqual(h.calls.at(-1), [
      'add',
      { cwd: '/repo', parentId: 'root', runId: 'run-1', tickets: jsonPayload },
    ])
    assert.equal(Object.hasOwn(out2, 'warnings'), false)

    const started = await h.invoke('dag_run', {
      runId: 'run-1',
      manifest: {
        spec_id: 'spec-1',
        tickets: [{ id: 'T1', title: 'Check logs', agent: 'implementer' }],
      },
    })
    assert.deepEqual(started.warnings, sampleWarnings)
  } finally {
    await h.close()
  }
})

test('docs/user-guide.md documents ticket categories, auto-supersede, and early warnings', () => {
  const guide = readFileSync(join(root, 'docs', 'user-guide.md'), 'utf8')

  const outcomeSection = guide.slice(
    guide.indexOf('### 工单结果声明、完成判定与交接报告'),
    guide.indexOf('### 工单之间的异步问答'),
  )
  assert.match(outcomeSection, /纯只读工单/)
  assert.match(outcomeSection, /非终验的 `agent: "verifier"` 工单/)
  assert.match(outcomeSection, /final_verifier: false/)
  assert.match(outcomeSection, /DAG-Outcome: no_changes/)
  assert.match(outcomeSection, /修改仓库文件的代码\/文档工单/)
  assert.match(outcomeSection, /NEEDS_ATTENTION/)
  assert.match(outcomeSection, /前置配置提醒.*warnings/)

  const addSection = guide.slice(
    guide.indexOf('## 追加工单'),
    guide.indexOf('## 中断与持久化'),
  )
  assert.match(addSection, /supersedes/)
  assert.match(addSection, /supersede_reason/)
  assert.match(addSection, /supersedeReason/)
  assert.match(addSection, /mode: "auto"/)
  assert.match(addSection, /actor: "dag_add"/)
  assert.match(addSection, /ticket_supersede_skipped/)
  assert.match(addSection, /看板手动替代/)
  assert.match(addSection, /mode: "manual"/)
  assert.match(addSection, /finalVerifier/)
  assert.match(addSection, /reviewGate/)
  assert.match(addSection, /warnings/)
})
