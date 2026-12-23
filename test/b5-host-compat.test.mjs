import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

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

function harness(childEvents, headerCwd = '/main-repo') {
  const roster = new Map()
  const logs = new Map()
  const events = new Map()
  const authSeen = []
  const activitySeen = []
  let cleanup
  const controller = {
    attach: async () => ({}),
    close: async () => {},
    childAuthorization: async (identity) => {
      authSeen.push({ parentId: identity.parentId, childId: identity.childId, cwd: identity.cwd })
      return 'authorized'
    },
    workerActivity: async (identity, kind) => {
      activitySeen.push({ cwd: identity.cwd, kind })
      return true
    },
  }
  globalThis[Symbol.for('dag-test-coordinator')] = () => controller

  const root = { id: 'root', session: { header: { id: 'root', cwd: headerCwd } } }
  const child = {
    id: 'child',
    session: {
      header: {
        id: 'child',
        origin: 'subagent',
        delegationDepth: 1,
        parentSession: 'root',
        cwd: headerCwd,
      },
    },
  }
  roster.set('root', root)
  roster.set('child', child)
  logs.set('root', { session: root.session.header, inheritedEventCount: 0, events: [] })
  logs.set('child', { session: child.session.header, inheritedEventCount: 0, events: childEvents })

  const ctx = {
    tools: { register() {}, guard() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 1 },
    agents: { get: (id) => roster.get(id), list: () => [...roster.values()] },
    workingDirectory: { ensure: async () => headerCwd },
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
  }
  apply(ctx, { checks: {}, maxWorkers: 2, checkTimeoutMs: 500 })
  return {
    child,
    events,
    authSeen,
    activitySeen,
    close: () => cleanup(),
  }
}

async function runStep(h) {
  return h.events.get('agent/pre-step')({ agent: h.child }, () => ({ kind: 'enter' }))
}

test('childIdentity uses workspace-root/change on DSH 0.3.0-rc.4 and ignores later cd', async () => {
  const h = harness([
    { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
    { type: 'workspace-root/change', data: { cwd: '/wt-rc4', host: 'local' } },
    { type: 'workspace-root/change', data: { cwd: '/later-cd', host: 'local' } },
  ])
  assert.equal((await runStep(h)).kind, 'enter')
  assert.deepEqual(h.authSeen, [{ parentId: 'root', childId: 'child', cwd: '/wt-rc4' }])
  assert.deepEqual(h.activitySeen, [{ cwd: '/wt-rc4', kind: 'model-step' }])
  await h.close()
})

test('childIdentity falls back to working-directory/change on DSH 0.2.2-rc.5 and ignores later cd', async () => {
  const h = harness([
    { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
    { type: 'working-directory/change', data: { cwd: '/wt-rc5' } },
    { type: 'working-directory/change', data: { cwd: '/later-cd' } },
  ])
  assert.equal((await runStep(h)).kind, 'enter')
  assert.deepEqual(h.authSeen, [{ parentId: 'root', childId: 'child', cwd: '/wt-rc5' }])
  assert.deepEqual(h.activitySeen, [{ cwd: '/wt-rc5', kind: 'model-step' }])
  await h.close()
})

test('childIdentity prefers workspace-root/change when both event types coexist regardless of order', async () => {
  for (const order of [
    [
      { type: 'working-directory/change', data: { cwd: '/legacy-cwd' } },
      { type: 'workspace-root/change', data: { cwd: '/preferred-rc4-cwd', host: 'local' } },
    ],
    [
      { type: 'workspace-root/change', data: { cwd: '/preferred-rc4-cwd', host: 'local' } },
      { type: 'working-directory/change', data: { cwd: '/legacy-cwd' } },
    ],
  ]) {
    const h = harness([
      { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
      ...order,
    ])
    assert.equal((await runStep(h)).kind, 'enter')
    assert.deepEqual(h.authSeen, [{ parentId: 'root', childId: 'child', cwd: '/preferred-rc4-cwd' }])
    assert.deepEqual(h.activitySeen, [{ cwd: '/preferred-rc4-cwd', kind: 'model-step' }])
    await h.close()
  }
})

test('childIdentity falls back to session header cwd when neither event is present after descriptor', async () => {
  const h = harness(
    [
      { type: 'workspace-root/change', data: { cwd: '/before-descriptor' } },
      { type: 'subagent/descriptor', data: { label: 'dsh-agent-teams/r/A#1' } },
    ],
    '/header-fallback',
  )
  assert.equal((await runStep(h)).kind, 'enter')
  assert.deepEqual(h.authSeen, [{ parentId: 'root', childId: 'child', cwd: '/header-fallback' }])
  assert.deepEqual(h.activitySeen, [{ cwd: '/header-fallback', kind: 'model-step' }])
  await h.close()
})
