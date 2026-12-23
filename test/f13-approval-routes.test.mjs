import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { Coordinator } from '../src/coordinator.mjs'
import { RunCatalog, mountApproval, mountDashboard, resetProviderCache } from '../src/dashboard.mjs'

const clientSource = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')

const catalog = {
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      models: [
        { id: 'fast-1', name: 'Fast 1', efforts: [], defaultEffort: null },
        {
          id: 'deep-2',
          name: 'Deep 2',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      ],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      ],
    },
    {
      id: 'google',
      name: 'Google',
      models: [
        {
          id: 'gemini-2.5-pro',
          name: 'Gemini 2.5 Pro',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      ],
    },
  ],
  failures: [],
}

const flush = () => new Promise((r) => setImmediate(r))
const settle = async () => {
  for (let i = 0; i < 8; i++) await flush()
}

// Stateful React stand-in that preserves hook state per component instance path
// across re-renders, dynamic lists, and polled dashboard updates.
function mountPlanReview(initialRun, { modelCatalog = catalog, postRespond } = {}) {
  let definition
  let currentRun = initialRun
  const posts = []
  const gets = []
  const timers = []

  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, cleared: false })
      return timers.length
    },
    clearTimeout: (id) => {
      if (timers[id - 1]) timers[id - 1].cleared = true
    },
    fetch: async (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push([url, body])
        if (postRespond) return postRespond(url, body)
        return { ok: true, status: 200, text: async () => '', json: async () => ({}) }
      }
      gets.push(url)
      if (String(url).includes('api/agent-teams.models')) {
        return { ok: true, status: 200, json: async () => modelCatalog }
      }
      const view = { runs: [currentRun], selected: currentRun }
      return { ok: true, status: 200, json: async () => view }
    },
    AbortController,
    URLSearchParams,
    structuredClone,
  })

  const instances = new Map()
  let active = null
  let pendingEffects = []

  const getInstance = (path, type) => {
    let inst = instances.get(path)
    if (!inst || inst.type !== type) {
      inst = { type, hooks: [], effects: [] }
      instances.set(path, inst)
    }
    return inst
  }

  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    }),
    useState(init) {
      const inst = active
      const idx = inst.cursor++
      if (!(idx in inst.hooks)) inst.hooks[idx] = typeof init === 'function' ? init() : init
      const setState = (next) => {
        inst.hooks[idx] = typeof next === 'function' ? next(inst.hooks[idx]) : next
      }
      return [inst.hooks[idx], setState]
    },
    useRef(current) {
      const inst = active
      const idx = inst.cursor++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current }
      return inst.hooks[idx]
    },
    useEffect(fn, deps) {
      const inst = active
      const idx = inst.cursor++
      const prev = inst.effects[idx]
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        pendingEffects.push({ inst, idx, fn, deps })
      }
    },
  }

  let tabSlot = null
  const register = (meta, component) => {
    if (meta.name === 'sidebar.right.pane.tab') tabSlot = { meta, component }
  }
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: { inject: (_, fn) => fn(), register },
    inject(_names, fn) {
      fn({
        effect: (f) => f(),
        slots: { inject: (_, f) => f(), register },
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: { openTab: () => {}, openResource: () => {}, isExpanded: () => false },
        sessions: { refreshSubagents: async () => {}, subagentAddress: () => undefined, openSubagent: () => {} },
        get: () => undefined,
        uiConversation: { events: { register: () => () => {} } },
        configForms: {
          get: () => ({ getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, mutate: async () => true }),
        },
      })
    },
  })

  function renderNode(node, path) {
    if (Array.isArray(node)) {
      return node
        .map((child, i) => {
          const k = child && typeof child === 'object' && child.props?.key !== undefined ? `k:${child.props.key}` : `i:${i}`
          return renderNode(child, `${path}/${k}`)
        })
        .filter((n) => n !== null)
    }
    if (node === null || node === undefined || node === false || node === true) return null
    if (typeof node !== 'object') return String(node)
    if (typeof node.type === 'function') {
      const inst = getInstance(path, node.type)
      const prev = active
      active = inst
      inst.cursor = 0
      try {
        const out = node.type({ ...node.props, children: node.children })
        return renderNode(out, `${path}/@`)
      } finally {
        active = prev
      }
    }
    return {
      type: node.type,
      props: node.props,
      children: renderNode(node.children, `${path}/${node.type}`),
    }
  }

  let tree = null
  const rerender = () => {
    pendingEffects = []
    tree = renderNode(
      {
        type: tabSlot.component,
        props: { sessionId: initialRun.parentId ?? 'session-captain' },
        children: [],
      },
      'root',
    )
    const effects = pendingEffects
    pendingEffects = []
    for (const e of effects) {
      e.inst.effects[e.idx]?.cleanup?.()
      const cleanup = e.fn()
      e.inst.effects[e.idx] = { deps: e.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
    }
    return tree
  }

  const init = async () => {
    rerender()
    await settle()
    rerender()
    await settle()
    return rerender()
  }

  const refreshWith = async (nextRun) => {
    currentRun = nextRun
    const poll = timers.findLast((t) => !t.cleared && !t.fired && t.ms === 2000)
    assert.ok(poll, 'expected an active 2s dashboard poll timer')
    poll.fired = true
    poll.fn()
    await settle()
    return rerender()
  }

  return {
    init,
    rerender,
    refreshWith,
    setRun: (nextRun) => {
      currentRun = nextRun
    },
    get tree() {
      return tree
    },
    posts,
    gets,
  }
}

const text = (node) =>
  typeof node === 'string' ? node : node.type === 'style' ? '' : (node.children ?? []).map(text).join('')

function findAll(node, match, out = []) {
  if (!node || typeof node === 'string') return out
  if (match(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, match, out)
  return out
}
const find = (node, match) => findAll(node, match)[0]

function pickModel(app, triggerLabel, key) {
  let pane = app.rerender()
  const trigger = find(pane, (n) => n.props['aria-label'] === triggerLabel)
  assert.ok(trigger, `missing model trigger: ${triggerLabel}`)
  trigger.props.onClick()
  pane = app.rerender()
  const search = find(pane, (n) => n.props.className === 'dtd-model-search' && find(n, (c) => c.props['aria-label'] === triggerLabel))
  const option = find(search, (n) => n.props['data-dag-model-option'] === key)
  assert.ok(option, `missing model option ${key} for ${triggerLabel}`)
  option.props.onClick()
  return app.rerender()
}

function pickEffort(app, selectLabel, value) {
  const pane = app.rerender()
  const select = find(pane, (n) => n.type === 'select' && n.props['aria-label'] === selectLabel)
  assert.ok(select, `missing effort select: ${selectLabel}`)
  select.props.onChange({ target: { value } })
  return app.rerender()
}

const mKey = (provider, model) => (model ? JSON.stringify([provider, model]) : '')

function baseRun({ revision = '1'.repeat(64), presets, tickets } = {}) {
  return {
    key: 'k'.repeat(64),
    runId: 'f13-plan',
    parentId: 'session-captain',
    mode: 'staged',
    attached: true,
    revision,
    total: tickets.length,
    counts: { PENDING: tickets.length },
    captain: { provider: 'acme', model: 'deep-2' },
    presets,
    tickets: tickets.map((t) => ({ status: 'PENDING', dependsOn: [], attempt: 0, ...t })),
  }
}

test('F13: editing role A then appending role B with independent model and effort keeps A edit and preserves B route', async () => {
  const presets = [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'reviewer', name: '审查', provider: '', model: '', reasoningEffort: '' },
    { id: 'docs', name: '文档员', provider: '', model: '', reasoningEffort: '' },
  ]
  const rev1 = baseRun({
    revision: '1'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: '实现核心', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'C1', title: '补文档', agent: 'docs', route: { provider: '', model: '', reasoningEffort: '' } },
    ],
  })
  const app = mountPlanReview(rev1)
  await app.init()

  // Edit role A (implementer) to acme/fast-1.
  let pane = pickModel(app, '实现者 的模型', mKey('acme', 'fast-1'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('acme', 'fast-1'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, '')

  // Refresh plan: append new role B (reviewer) with independent model+effort, and update unedited role C (docs).
  const rev2 = baseRun({
    revision: '2'.repeat(64),
    presets,
    tickets: [
      ...rev1.tickets,
      {
        id: 'B1',
        title: '独立审查',
        kind: 'review',
        agent: 'reviewer',
        route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
      },
    ].map((t) =>
      t.id === 'C1' ? { ...t, route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' } } : t,
    ),
  })
  pane = await app.refreshWith(rev2)

  // Version check stays active before reconfirmation.
  const notice = find(pane, (n) => n.props['data-dag-plan-changed'] !== undefined)
  assert.ok(notice, 'plan-changed banner is shown')
  assert.match(text(notice), /新增工单 B1/)
  assert.equal(find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.disabled, true)

  // Visible pickers reflect A's user edit AND B's + C's latest planned routes.
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('acme', 'fast-1'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A1 的模型').props['data-dag-model-value'], mKey('acme', 'fast-1'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的思考强度').props.value, 'low')

  // Reconfirm and approve.
  find(notice, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  assert.equal(find(pane, (n) => n.props['data-dag-plan-changed'] !== undefined), undefined)
  const approveBtn = find(pane, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.equal(approveBtn.props.disabled, false)
  approveBtn.props.onClick()
  await settle()

  assert.equal(app.posts.length, 1)
  assert.equal(app.posts[0][0], 'api/agent-teams.approve')
  assert.equal(app.posts[0][1].revision, rev2.revision)
  assert.deepEqual(app.posts[0][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'C1', agent: 'docs', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'B1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
})

test('F13: stale-revision 409 refresh appends a brand-new role B not in earlier presets and preserves A edits', async () => {
  const rev1 = baseRun({
    revision: 'a'.repeat(64),
    presets: [{ id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' }],
    tickets: [{ id: 'A1', title: '实现', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } }],
  })
  const rev2 = baseRun({
    revision: 'b'.repeat(64),
    presets: [
      { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
      { id: 'auditor', name: '审计', provider: '', model: '', reasoningEffort: '' },
    ],
    tickets: [
      ...rev1.tickets,
      {
        id: 'B1',
        title: '安全审计',
        kind: 'audit',
        agent: 'auditor',
        route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
      },
    ],
  })

  let attempt = 0
  const app = mountPlanReview(rev1, {
    postRespond: async (_url, body) => {
      attempt++
      if (attempt === 1) {
        assert.equal(body.revision, rev1.revision)
        app.setRun(rev2)
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ code: 'stale-revision', message: 'The plan changed after you reviewed it' }),
        }
      }
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) }
    },
  })
  await app.init()

  pickModel(app, '实现者 的模型', mKey('google', 'gemini-2.5-pro'))
  let pane = pickEffort(app, '实现者 的思考强度', 'low')
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()
  pane = app.rerender()

  // 409 triggered refresh to rev2, showed plan-changed alert and blocked approval.
  const notice = find(pane, (n) => n.props['data-dag-plan-changed'] !== undefined)
  assert.ok(notice)
  assert.equal(find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.disabled, true)
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审计 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审计 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, 'low')

  find(notice, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()

  assert.equal(app.posts.length, 2)
  assert.equal(app.posts[1][1].revision, rev2.revision)
  assert.deepEqual(app.posts[1][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'B1', agent: 'auditor', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
})

test('F13: editing only effort does not freeze model and editing only model does not freeze effort', async () => {
  const presets = [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'docs', name: '文档员', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
  ]
  const rev1 = baseRun({
    revision: '1'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: 'acme', model: 'fast-1', reasoningEffort: '' } },
    ],
  })
  const app = mountPlanReview(rev1)
  await app.init()

  // Edit ONLY implementer's effort (not its model), and ONLY docs's model (not its effort).
  pickEffort(app, '实现者 的思考强度', 'low')
  pickModel(app, '文档员 的模型', mKey('anthropic', 'claude-opus-4-6'))

  // Refresh updates implementer's model and docs's effort.
  const rev2 = baseRun({
    revision: '2'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
    ],
  })
  let pane = await app.refreshWith(rev2)

  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的思考强度').props.value, 'high')

  // Refresh again: implementer moves to acme/fast-1 which does not support 'low' -> clamped to ''.
  const rev3 = baseRun({
    revision: '3'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'fast-1', reasoningEffort: '' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
    ],
  })
  pane = await app.refreshWith(rev3)
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('acme', 'fast-1'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, '')

  find(pane, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()
  assert.deepEqual(app.posts[0][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'D1', agent: 'docs', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
})

test('F13: bulk model and bulk effort edits do not freeze unchecked members, unedited fields, or appended role B', async () => {
  const presets = [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'docs', name: '文档员', provider: '', model: '', reasoningEffort: '' },
    { id: 'test-writer', name: '测试员', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'reviewer', name: '审查', provider: '', model: '', reasoningEffort: '' },
  ]
  const rev1 = baseRun({
    revision: '1'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: '', model: '', reasoningEffort: '' } },
      { id: 'T1', title: 'T1', agent: 'test-writer', route: { provider: 'acme', model: 'fast-1', reasoningEffort: '' } },
    ],
  })
  const app = mountPlanReview(rev1)
  let pane = await app.init()

  // Check implementer and docs; leave test-writer unchecked.
  find(pane, (n) => n.props['aria-label'] === '选择 实现者').props.onChange()
  find(pane, (n) => n.props['aria-label'] === '选择 文档员').props.onChange()
  pane = app.rerender()

  // Bulk pick google/gemini-2.5-pro without touching bulk effort.
  pane = pickModel(app, '批量修改模型', mKey('google', 'gemini-2.5-pro'))

  // Refresh: append role B (reviewer), update unchecked test-writer, and update docs planned effort.
  const rev2 = baseRun({
    revision: '2'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'low' } },
      { id: 'T1', title: 'T1', agent: 'test-writer', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'low' } },
      { id: 'B1', title: 'B1', kind: 'review', agent: 'reviewer', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
    ],
  })
  pane = await app.refreshWith(rev2)

  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '文档员 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '测试员 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '测试员 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的思考强度').props.value, 'high')

  // Now apply bulk effort 'low' to checked members only (implementer & docs).
  pane = pickEffort(app, '批量修改思考强度', 'low')
  find(pane, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()

  assert.deepEqual(app.posts[0][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'D1', agent: 'docs', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'T1', agent: 'test-writer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'low' },
    { id: 'B1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
})

test('F13: clearing overrides (host default, inherit, and reset all) behaves cleanly across refreshes', async () => {
  const presets = [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'auditor', name: '审计', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'reviewer', name: '审查', provider: '', model: '', reasoningEffort: '' },
  ]
  const rev1 = baseRun({
    revision: '1'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'AUD-1', title: 'AUD-1', kind: 'audit', agent: 'auditor', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' } },
      { id: 'AUD-2', title: 'AUD-2', kind: 'audit', agent: 'auditor', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
    ],
  })
  const app = mountPlanReview(rev1)
  let pane = await app.init()

  // Clear implementer model to 宿主默认 (''), and clear AUD-2 manifest override via 恢复继承,
  // then set ONLY AUD-2's effort to 'low' (should inherit auditor's model, not resurrect Claude).
  pickModel(app, '实现者 的模型', '')
  find(pane, (n) => n.props['aria-label'] === 'AUD-2 恢复继承').props.onClick()
  pane = app.rerender()
  pane = pickEffort(app, 'AUD-2 的思考强度', 'low')

  const rev2 = baseRun({
    revision: '2'.repeat(64),
    presets,
    tickets: [
      ...rev1.tickets,
      { id: 'B1', title: 'B1', kind: 'review', agent: 'reviewer', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
    ],
  })
  pane = await app.refreshWith(rev2)

  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], '')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, '')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的思考强度').props.value, 'high')

  // Clicking 恢复计划原值 restores every role and ticket to rev2's latest plan.
  find(pane, (n) => n.type === 'button' && text(n) === '恢复计划原值').props.onClick()
  pane = app.rerender()
  assert.equal(find(pane, (n) => n.type === 'button' && text(n) === '恢复计划原值'), undefined)
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('acme', 'deep-2'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))

  find(pane, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()

  assert.deepEqual(app.posts[0][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'AUD-1', agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'AUD-2', agent: 'auditor', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
    { id: 'B1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
})

test('F13: ticket-level routes, manifest overrides, owner reassignment, and clones stay accurate across refresh', async () => {
  const presets = [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'auditor', name: '审计', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'docs', name: '文档员', provider: '', model: '', reasoningEffort: '' },
    { id: 'reviewer', name: '审查', provider: '', model: '', reasoningEffort: '' },
  ]
  const rev1 = baseRun({
    revision: '1'.repeat(64),
    presets,
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'A2', title: 'A2', agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'docs', route: { provider: '', model: '', reasoningEffort: '' } },
      { id: 'AUD-1', title: 'AUD-1', kind: 'audit', agent: 'auditor', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' } },
      { id: 'AUD-2', title: 'AUD-2', kind: 'audit', agent: 'auditor', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
    ],
  })
  const app = mountPlanReview(rev1)
  let pane = await app.init()

  // Ticket-level effort-only edit on A1 and AUD-2; clone A1 and edit clone to google/gemini-2.5-pro low; reassign A2 -> docs.
  pickEffort(app, 'A1 的思考强度', 'low')
  pickEffort(app, 'AUD-2 的思考强度', 'low')
  pane = app.rerender()
  find(pane, (n) => n.props['data-dag-add-clone'] === 'A1').props.onClick()
  pane = app.rerender()
  pickModel(app, 'A1-m2 的模型', mKey('google', 'gemini-2.5-pro'))
  pickEffort(app, 'A1-m2 的思考强度', 'low')
  pane = app.rerender()
  find(pane, (n) => n.props['aria-label'] === 'A2 的负责人').props.onChange({ target: { value: 'docs' } })

  // Refresh:
  // - implementer planned model moves to google/gemini-2.5-pro (high)
  // - AUD-2 manifest route moves to acme/deep-2 (high)
  // - unedited D1 owner moves to reviewer
  // - new role B ticket B1 arrives on reviewer with anthropic/claude-opus-4-6 (high)
  const rev2 = baseRun({
    revision: '2'.repeat(64),
    presets: presets.map((p) =>
      p.id === 'implementer' ? { ...p, provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'high' } : p,
    ),
    tickets: [
      { id: 'A1', title: 'A1', agent: 'implementer', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'high' } },
      { id: 'A2', title: 'A2', agent: 'implementer', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'high' } },
      { id: 'D1', title: 'D1', agent: 'reviewer', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
      { id: 'AUD-1', title: 'AUD-1', kind: 'audit', agent: 'auditor', route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' } },
      { id: 'AUD-2', title: 'AUD-2', kind: 'audit', agent: 'auditor', route: { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } },
      { id: 'B1', title: 'B1', kind: 'review', agent: 'reviewer', route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' } },
    ],
  })
  pane = await app.refreshWith(rev2)

  // Clone B1 after refresh — it must seed from B1's latest route, not empty defaults.
  find(pane, (n) => n.props['data-dag-add-clone'] === 'B1').props.onClick()
  pane = app.rerender()

  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A1 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A1 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A1-m2 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A1-m2 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'A2 的负责人').props.value, 'docs')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'D1 的负责人').props.value, 'reviewer')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'], mKey('acme', 'deep-2'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'AUD-2 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1-m2 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1-m2 的思考强度').props.value, 'high')

  find(pane, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()

  assert.equal(app.posts[0][1].revision, rev2.revision)
  assert.deepEqual(app.posts[0][1].choices, [
    { id: 'A1', agent: 'implementer', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'A1-m2', cloneOf: 'A1', agent: 'implementer', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    { id: 'A2', agent: 'docs', provider: '', model: '', reasoningEffort: '' },
    { id: 'D1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
    { id: 'AUD-1', agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'AUD-2', agent: 'auditor', provider: 'acme', model: 'deep-2', reasoningEffort: 'low' },
    { id: 'B1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
    { id: 'B1-m2', cloneOf: 'B1', agent: 'reviewer', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
  assert.deepEqual(app.posts[0][1].memberDefaults, [
    { agent: 'implementer', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'high' },
    { agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
  ])
})

test('F13 end-to-end: real dashboard and approval routes preserve A edits and appended B route across revision refresh', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-f13-e2e-'))
  let co
  resetProviderCache()
  t.after(async () => {
    resetProviderCache()
    await co?.close()
    rmSync(root, { recursive: true, force: true })
  })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init', '--allow-empty'], { cwd: root })

  const runCatalog = new RunCatalog(join(root, 'profile'))
  const agents = {
    implementer: { name: '实现者', instructions: 'Implement.', provider: 'acme', model: 'deep-2', reasoningEffort: 'high', maxConcurrent: 0 },
    reviewer: { name: '审查', instructions: 'Review.', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
  }
  const llm = {
    listProviders: () => catalog.providers.map((p) => ({ id: p.id, name: p.name })),
    async listModels(providerId) {
      return (catalog.providers.find((p) => p.id === providerId)?.models ?? []).map((m) => ({ id: m.id, name: m.name }))
    },
    async resolveModelInfo(providerId, modelId) {
      const m = catalog.providers.find((p) => p.id === providerId)?.models.find((x) => x.id === modelId)
      return { reasoning: { efforts: m?.efforts ?? [], defaultEffort: m?.defaultEffort ?? null } }
    },
  }
  const validated = []
  co = new Coordinator({
    agents,
    requireApproval: true,
    rememberRun: (...args) => runCatalog.remember(...args),
    validateRoutes: async (tickets) => validated.push(tickets),
    launch: async () => ({ dispose: async () => {}, result: new Promise(() => {}) }),
  })

  const endpoints = {}
  const ctx = { connection: { fetch: { register: (r) => (endpoints[r.path] = r) } } }
  mountDashboard(ctx, runCatalog, co, () => undefined)
  mountApproval(ctx, runCatalog, co, () => llm)

  const q = { cwd: root, parentId: 'session-captain', runId: 'f13-e2e' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'f13-e2e',
      final_verification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'A1', title: '实现', agent: 'implementer' }],
    },
  })

  const fetchDashboard = async () => {
    const res = await endpoints['/api/agent-teams.dashboard'].fetch(
      new Request('http://x/api/agent-teams.dashboard?parent=session-captain'),
    )
    return res.json()
  }

  let latest = (await fetchDashboard()).selected
  const app = mountPlanReview(latest, {
    postRespond: async (_url, body) => {
      const res = await endpoints['/api/agent-teams.approve'].fetch(
        new Request('http://x/api/agent-teams.approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
          body: JSON.stringify(body),
        }),
      )
      const txt = await res.text()
      latest = (await fetchDashboard()).selected
      app.setRun(latest)
      return {
        ok: res.ok,
        status: res.status,
        text: async () => txt,
        json: async () => (txt ? JSON.parse(txt) : {}),
      }
    },
  })
  await app.init()

  // User edits role A (implementer) to google/gemini-2.5-pro + low.
  pickModel(app, '实现者 的模型', mKey('google', 'gemini-2.5-pro'))
  let pane = pickEffort(app, '实现者 的思考强度', 'low')

  // While user reviews, captain appends role B (reviewer) with independent model + effort.
  await co.add({
    ...q,
    tickets: [
      {
        id: 'B1',
        title: '审查',
        kind: 'review',
        agent: 'reviewer',
        route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
      },
    ],
  })

  // Approving stale revision hits real 409 stale-revision, refreshes from real dashboard, keeps A edit & shows B route.
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()
  pane = app.rerender()

  const notice = find(pane, (n) => n.props['data-dag-plan-changed'] !== undefined)
  assert.ok(notice, 'real 409 refresh surfaces plan-changed notice')
  assert.match(text(notice), /新增工单 B1/)
  assert.equal(find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.disabled, true)
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的模型').props['data-dag-model-value'], mKey('google', 'gemini-2.5-pro'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '实现者 的思考强度').props.value, 'low')
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === '审查 的思考强度').props.value, 'high')
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的模型').props['data-dag-model-value'], mKey('anthropic', 'claude-opus-4-6'))
  assert.equal(find(pane, (n) => n.props['aria-label'] === 'B1 的思考强度').props.value, 'high')
  assert.equal((await co.status(q)).mode, 'staged', 'stale approval kept run staged')

  // Reconfirm and approve against real /api/agent-teams.approve.
  find(notice, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  pane = app.rerender()
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await settle()

  assert.equal((await co.status(q)).mode, 'active', 'reconfirmed approval activated the run')
  assert.equal(validated.length, 1)
  const byId = new Map(validated[0].map((item) => [item.id, item.agentSpec]))
  assert.deepEqual(
    { provider: byId.get('A1').provider, model: byId.get('A1').model, reasoningEffort: byId.get('A1').reasoningEffort ?? '' },
    { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low' },
  )
  assert.deepEqual(
    { provider: byId.get('B1').provider, model: byId.get('B1').model, reasoningEffort: byId.get('B1').reasoningEffort ?? '' },
    { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  )
})
