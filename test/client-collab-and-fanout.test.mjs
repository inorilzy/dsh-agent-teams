import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

// Renders the browser entry without DSH or a DOM, the same way
// client-board.test.mjs does: a stand-in React builds a plain element tree and
// useState calls receive the seeded values in hook order.
function loadHost(seeds, { config = { status: 'loading' } } = {}) {
  let definition
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  const posts = []
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: (url, init) => {
      if (init?.method === 'POST') posts.push([url, JSON.parse(init.body)])
      return new Promise(() => {})
    },
    AbortController,
    URLSearchParams,
    structuredClone,
  })
  const queue = [...seeds]
  const sets = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [queue.length ? queue.shift() : typeof init === 'function' ? init() : init, (v) => sets.push(v)],
    useRef: (current) => ({ current }),
    useEffect: () => {},
  }
  const slots = {}
  const register = (meta, component) => (slots[meta.name] = { meta, component })
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: { inject: (_, fn) => fn(), register },
    inject(names, fn) {
      fn({
        effect: (f) => f(),
        slots: { inject: (_, f) => f(), register },
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: { openTab: () => {}, openResource: () => {}, isExpanded: () => false },
        sessions: { refreshSubagents: async () => {}, subagentAddress: () => undefined, openSubagent: () => {} },
        get: () => undefined,
        uiConversation: { events: { register: () => () => {} } },
        configForms: {
          get: () => ({ getSnapshot: () => config, subscribe: () => () => {}, mutate: async () => true }),
        },
      })
    },
  })
  const renderSlot = (name, props = {}) => {
    const { meta, component } = slots[name]
    return render({ type: component, props: { ...props, ...meta.inject?.(props.sessionId) }, children: [] })
  }
  return { renderSlot, posts, sets }
}

function render(node) {
  if (Array.isArray(node)) return node.map(render).filter((n) => n !== null)
  if (node === null || node === undefined || node === false || node === true) return null
  if (typeof node !== 'object') return String(node)
  if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }))
  return { type: node.type, props: node.props, children: render(node.children) }
}
const text = (node) => (typeof node === 'string' ? node : node.type === 'style' ? '' : node.children.map(text).join(''))
function findAll(node, match, out = []) {
  if (typeof node === 'string') return out
  if (match(node)) out.push(node)
  for (const child of node.children) findAll(child, match, out)
  return out
}
const find = (node, match) => findAll(node, match)[0]

const NOW = 1_800_000_000_000
const presets = [
  { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: '', maxConcurrent: 0 },
  { id: 'verifier', name: '验收员', provider: '', model: '', reasoningEffort: '', maxConcurrent: 1 },
  { id: 'reviewer', name: '审查', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
]
function activeRun(tickets, extra = {}) {
  const counts = {}
  for (const t of tickets) counts[t.status] = (counts[t.status] ?? 0) + 1
  return {
    key: 'k'.repeat(64),
    runId: 'big-01',
    mode: 'active',
    complete: false,
    total: tickets.length,
    counts,
    presets,
    now: NOW,
    tickets: tickets.map((t) => ({ dependsOn: [], attempt: 0, ...t })),
    ...extra,
  }
}

// Seeds: Dashboard (data, selectedKey, error, lastRead), RunWorkspace (jump),
// RunProgress (filter, listOpen, mapOpen, hovered, selected), DependencyMap
// (available), LiveCollaboration (selectedMember, selectedThread, width).
function board(run, { width = 0, memberKey = '', selected = null, listOpen = true } = {}) {
  const view = { runs: [run], selected: run }
  const host = loadHost([view, run.key, '', null, null, 'all', listOpen, true, null, selected, null, memberKey, '', width])
  return host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
}

// A captain plus `workers` running workers, each with its own model.
function team(workers) {
  return Array.from({ length: workers }, (_, i) => ({
    id: 'W' + String(i + 1).padStart(2, '0'),
    status: 'RUNNING',
    attempt: 1,
    agent: i % 3 === 0 ? 'reviewer' : 'implementer',
    effectiveRoute: { provider: 'acme', model: 'vendor/model-' + (i % 4) },
    livePhase: { stage: 'agent' },
  }))
}

function assertNoOverlap(root) {
  const map = find(root, (n) => n.props['data-dag-collab-map'] !== undefined)
  const nodes = findAll(map, (n) => n.props['data-dag-collab-member'] !== undefined)
  const grid = map.props['data-layout'] === 'grid'
  const w = (n) => (grid ? n.props.style.maxWidth : 98)
  const h = grid ? 70 : 64
  for (const n of nodes) {
    const { left, top } = n.props.style
    assert.ok(left - w(n) / 2 >= 0 && left + w(n) / 2 <= map.props.style.width, 'node inside the map horizontally')
    assert.ok(top - 22 >= 0 && top + 56 <= map.props.style.height, 'node inside the map vertically')
  }
  for (let i = 0; i < nodes.length; i++)
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i].props.style, b = nodes[j].props.style
      const apart = Math.abs(a.left - b.left) >= Math.min(w(nodes[i]), w(nodes[j])) || Math.abs(a.top - b.top) >= h
      assert.ok(apart, 'nodes ' + i + ' and ' + j + ' overlap')
    }
  return { map, nodes }
}

for (const [workers, label] of [[1, '2'], [6, '7'], [16, '17'], [32, '33']])
  for (const width of [440, 280])
    test(label + ' members at ' + width + 'px render the graphical map, never a member dropdown', () => {
      const root = board(activeRun(team(workers)), { width })
      const section = find(root, (n) => n.props['aria-label'] === '团队协作')
      assert.equal(section.props['data-dag-collab-layout'], 'map')
      assert.equal(findAll(root, (n) => n.type === 'select' && n.props['aria-label'] === '选择成员').length, 0)
      const { map, nodes } = assertNoOverlap(root)
      assert.equal(map.props['data-dag-collab-map'], workers + 1)
      assert.equal(nodes.length, workers + 1)
      // The SVG uses the measured pixels without stretching.
      const svg = find(map, (n) => n.type === 'svg' && n.props.className === 'dtd-collab-routes')
      assert.equal(svg.props.viewBox, '0 0 ' + map.props.style.width + ' ' + map.props.style.height)
      assert.equal(svg.props.preserveAspectRatio, undefined)
      const expected = workers + 1 <= 6 && width >= 340 ? 'ring' : 'grid'
      assert.equal(map.props['data-layout'], expected)
      if (expected === 'grid') {
        // The captain hub sits on top, centred; workers follow below it.
        const captain = nodes.find((n) => n.props['data-role'] === 'captain').props.style
        assert.equal(captain.left, map.props.style.width / 2)
        assert.ok(nodes.every((n) => n === nodes[0] || n.props.style.top > captain.top))
        assert.ok(find(root, (n) => n.props.className === 'dtd-collab-scroll'), 'a tall grid scrolls in place')
      }
    })

test('an unmeasured pane falls back to 320px and still draws the graph', () => {
  const root = board(activeRun(team(6)), { width: 0 })
  const map = find(root, (n) => n.props['data-dag-collab-map'] !== undefined)
  assert.equal(map.props.style.width, 320)
  assert.equal(map.props['data-layout'], 'grid')
})

test('worker nodes carry short model badges, state wording and a full tooltip; edges dim around a selection', () => {
  const tickets = team(16)
  tickets[2] = { ...tickets[2], status: 'INTEGRATED' }
  const ask = { id: 'q1', sender: { kind: 'ticket', ticketId: 'W01', attempt: 1 }, recipient: { kind: 'captain' }, status: 'pending', question: '确认接口？' }
  const ask2 = { id: 'q2', sender: { kind: 'ticket', ticketId: 'W02', attempt: 1 }, recipient: { kind: 'ticket', ticketId: 'W16', attempt: 1 }, status: 'pending', question: '字段？' }
  tickets[0] = { ...tickets[0], mailbox: [ask] }
  tickets[1] = { ...tickets[1], mailbox: [ask2] }
  tickets[15] = { ...tickets[15], mailbox: [ask2] }
  const root = board(activeRun(tickets), { width: 280, memberKey: JSON.stringify(['W02', 1]) })
  const node = (id) => find(root, (n) => n.props['data-dag-collab-member'] === JSON.stringify([id, 1]))
  assert.equal(find(node('W01'), (n) => n.props['data-dag-collab-model'] !== undefined).props['data-dag-collab-model'], 'model-0')
  assert.match(node('W01').props.title, /W01.*acme\/vendor\/model-0.*执行中/)
  assert.match(node('W03').props['aria-label'], /未在运行/)
  assert.equal(node('W03').props['data-inactive'], true)
  assert.match(text(find(root, (n) => n.props['data-role'] === 'captain')), /1/, 'the captain shows its unread count')
  const route = (id) => find(root, (n) => n.props['data-dag-route'] === id)
  assert.equal(route('q2').props['data-muted'], false)
  assert.equal(route('q1').props['data-muted'], true, 'edges unrelated to the selected member are dimmed')
  assert.ok(find(root, (n) => n.props['data-dag-agent-history'] === JSON.stringify(['W02', 1])))
})

test('workers sharing a template on the host default still get a badge', () => {
  const tickets = [
    { id: 'R1', status: 'RUNNING', attempt: 1, agent: 'reviewer' },
    { id: 'R2', status: 'RUNNING', attempt: 1, agent: 'reviewer' },
    { id: 'V', status: 'RUNNING', attempt: 1, agent: 'verifier' },
  ]
  const root = board(activeRun(tickets), { width: 440 })
  const badge = (id) => find(find(root, (n) => n.props['data-dag-collab-member'] === JSON.stringify([id, 1])),
    (n) => n.props['data-dag-collab-model'] !== undefined)
  assert.equal(badge('R1').props['data-dag-collab-model'], '宿主默认')
  assert.equal(badge('V'), undefined, 'a lone worker without a known model needs no badge')
})

const row = (root, id) => find(root, (n) => n.props['data-dag-ticket'] === id)
const concurrency = { sessionActive: 4, sessionLimit: 4, runActive: 2, runLimit: null, roleActive: { verifier: 1 }, roleLimits: { verifier: 1 }, hostCapacityUntil: 0 }

test('pending tickets name their exact wait reason in the list, the graph and the detail card', () => {
  const tickets = [
    { id: 'A', status: 'RUNNING', attempt: 1, agent: 'implementer', livePhase: { stage: 'agent' } },
    { id: 'B', status: 'RUNNING', attempt: 1, agent: 'verifier', livePhase: { stage: 'agent' } },
    { id: 'D', status: 'PENDING', agent: 'implementer', dependsOn: ['A', 'X'], waitReason: { kind: 'dependencies', done: 1, total: 2 } },
    { id: 'X', status: 'INTEGRATED', attempt: 1, agent: 'implementer' },
    { id: 'S', status: 'PENDING', agent: 'implementer', waitReason: { kind: 'session-capacity', active: 4, limit: 4 } },
    { id: 'V', status: 'PENDING', agent: 'verifier', waitReason: { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 } },
    { id: 'H', status: 'PENDING', agent: 'implementer', waitReason: { kind: 'host-capacity', until: NOW + 30_000 } },
    { id: 'R', status: 'PENDING', agent: 'implementer', attempt: 2, retryAt: NOW + 9_500, waitReason: { kind: 'retry-cooldown', until: NOW + 9_500 } },
    { id: 'P', status: 'PENDING', agent: 'implementer', waitReason: { kind: 'run-capacity', active: 2, limit: 2 } },
    { id: 'G', status: 'PENDING', agent: 'implementer', waitReason: { kind: 'budget' } },
  ]
  const root = board(activeRun(tickets, { attached: true, concurrency }), { selected: 'S' })
  assert.match(text(row(root, 'D')), /等待依赖 \(1\/2\)/)
  assert.match(text(row(root, 'S')), /等待会话并发名额 \(4\/4\)/)
  assert.match(text(row(root, 'V')), /等待模板并发名额 \(验收员 1\/1\)/)
  assert.match(text(row(root, 'H')), /等待宿主并发配额冷却 \(30s\)/)
  assert.match(text(row(root, 'R')), /等待退避重试 \(10s\)/)
  assert.match(text(row(root, 'P')), /等待本轮并发名额 \(2\/2\)/)
  assert.match(text(row(root, 'G')), /等待预算额度/)
  assert.doesNotMatch(text(root), /可派工|等待 Worker 名额/)
  const node = find(root, (n) => n.props['data-dag-node'] === 'V')
  assert.match(node.props['aria-label'], /等待模板并发名额 \(验收员 1\/1\)/)
  assert.equal(find(node, (n) => n.props['data-dag-wait'] !== undefined).props['data-dag-wait'], 'role-capacity')
  assert.match(text(find(root, (n) => n.props['data-dag-detail'] === 'S')), /等待会话并发名额 \(4\/4\)/)
  assert.match(text(find(root, (n) => n.props['data-dag-concurrency'] !== undefined)), /本会话 Worker 4\/4 · 本轮 2 · 模板上限 验收员 1\/1/)
})

test('an unattached ledger read drops live occupancy instead of inventing counts', () => {
  const tickets = [
    { id: 'A', status: 'INTEGRATED', attempt: 1 },
    { id: 'S', status: 'PENDING', agent: 'implementer', waitReason: { kind: 'session-capacity', active: 4, limit: 4 } },
    { id: 'D', status: 'PENDING', agent: 'implementer', dependsOn: ['A', 'S'] },
  ]
  const root = board(activeRun(tickets, { attached: false, concurrency }))
  assert.match(text(row(root, 'S')), /待派工/)
  assert.doesNotMatch(text(root), /4\/4|0\/16|等待会话并发名额/)
  assert.match(text(row(root, 'D')), /等待依赖 \(1\/2\)/, 'ledger dependencies are still real')
  assert.equal(find(root, (n) => n.props['data-dag-concurrency'] !== undefined), undefined)
})

test('blocker strings are Chinese and a submitted ticket shows its check queue', () => {
  const tickets = [
    { id: 'C', status: 'SUBMITTED', attempt: 1, blocker: 'check-capacity', waitReason: { kind: 'check-queue' } },
    { id: 'S', status: 'NEEDS_ATTENTION', attempt: 1, blocker: 'stop-unconfirmed' },
  ]
  const root = board(activeRun(tickets, { attached: true }), { selected: 'C' })
  assert.doesNotMatch(text(root), /Waiting for|Host has not/)
  assert.match(find(root, (n) => n.props['data-dag-node'] === 'C').props['aria-label'], /等待验收队列 · 等待验收名额/)
})

test('the diagnosis card names the session, role and host bottleneck with counts', () => {
  const tickets = [{ id: 'A', status: 'RUNNING', attempt: 1 }, { id: 'B', status: 'PENDING', agent: 'verifier' }]
  const card = (runDiagnosis) => find(board(activeRun(tickets, { attached: true, runDiagnosis })),
    (n) => n.props['data-dag-diagnosis'] === runDiagnosis.kind)
  assert.match(text(card({ kind: 'worker-capacity', scope: 'session', reason: 'session-capacity', active: 16, limit: 16 })),
    /等待会话并发名额 \(16\/16\).*不同会话互不阻塞/)
  assert.match(text(card({ kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent: 'verifier', active: 1, limit: 1 })),
    /等待模板并发名额 \(验收员 1\/1\)/)
  assert.match(text(card({ kind: 'worker-capacity' })), /等待 Worker 名额/, 'a legacy diagnosis keeps the generic wording')
  assert.match(text(card({ kind: 'host-capacity', wakeAt: NOW + 5000, until: NOW + 5000 })), /等待宿主并发配额冷却 \(5s\).*ACTIVATION_LIMIT_REACHED/)
})

test('read-only tickets read 已完成, keep a three-step bar and label the baseline 审查基线', () => {
  const tickets = [
    { id: 'RV', status: 'INTEGRATED', attempt: 1, kind: 'review', agent: 'reviewer', baseSha: 'abc1234', sourceSha: 'abc1234', landedSha: 'abc1234', path: '/probe/rv' },
    { id: 'AU', status: 'RUNNING', attempt: 1, kind: 'audit', agent: 'reviewer', baseSha: 'abc1234', livePhase: { stage: 'agent' } },
    { id: 'C', status: 'INTEGRATED', attempt: 1, agent: 'implementer', baseSha: 'aaa', sourceSha: 'bbb', landedSha: 'ccc' },
  ]
  const root = board(activeRun(tickets, { attached: true }), { selected: 'RV' })
  assert.match(text(row(root, 'RV')), /审查.*已完成/)
  assert.doesNotMatch(text(row(root, 'RV')), /已集成|成果提交|已集成提交|工单分支/)
  assert.match(text(row(root, 'RV')), /审查基线abc1234/)
  assert.match(text(row(root, 'RV')), /只读检出（无分支）/)
  assert.match(text(row(root, 'C')), /已集成/)
  const detail = find(root, (n) => n.props['data-dag-detail'] === 'RV')
  const steps = findAll(detail, (n) => n.props['data-dag-step'] !== undefined)
  assert.deepEqual(steps.map(text), ['准备快照', '执行中', '已完成'])
  assert.ok(steps.every((s) => s.props['data-state'] === 'done'))
  assert.match(text(detail), /审查基线 abc1234/)
  const running = find(board(activeRun(tickets, { attached: true }), { selected: 'AU' }), (n) => n.props['data-dag-detail'] === 'AU')
  assert.deepEqual(findAll(running, (n) => n.props['data-dag-step'] !== undefined).map((s) => s.props['data-state']), ['done', 'current', 'todo'])
})

test('settings name the per-session Worker cap and Agent templates', () => {
  const config = {
    status: 'ready', revision: 1, writable: true,
    value: { maxWorkers: 8, agents: { docs: { instructions: 'x', provider: '', model: '', reasoningEffort: '', maxConcurrent: 2 } } },
  }
  // AgentsPage state, then Editor: edit, notice, busy, model catalog, open rows.
  const page = loadHost([config, null, null, false, null, new Set([0])], { config }).renderSlot('plugins.bundle.config')
  const field = find(page, (n) => n.props['aria-label'] === '每个会话最大并发 Worker 数量')
  assert.equal(field.props.value, '8')
  assert.match(text(page), /按顶层会话独立计数.*同一会话中的多轮运行共享/)
  assert.ok(find(page, (n) => n.props['aria-label'] === 'Agent 模板列表'))
  assert.ok(find(page, (n) => n.type === 'button' && text(n) === '添加 Agent 模板'))
  assert.equal(find(page, (n) => n.props['aria-label'] === 'docs 的每个会话该模板最大并发 Worker 数量').props.value, '2')
  assert.match(text(page), /0 表示仅受每个会话最大并发 Worker 数量约束/)
  assert.match(text(find(page, (n) => n.props['data-dag-preset'] === 'docs')), /每会话 ≤ 2 个 Worker/)
  assert.doesNotMatch(text(page), /最大 Agent 数量|最大并发工单数|预设 Agent/)
})

const catalog = {
  providers: [{ id: 'acme', name: 'Acme', models: [
    { id: 'fast-1', name: 'Fast 1', efforts: [] },
    { id: 'deep-2', name: 'Deep 2', efforts: [{ id: 'high', name: 'High' }] },
  ] }],
  failures: [],
}
function stagedRun() {
  return {
    key: 'k'.repeat(64), runId: 'plan', parentId: 'session-captain', mode: 'staged', attached: true,
    revision: 'r'.repeat(64), total: 3, counts: { PENDING: 3 },
    captain: { provider: 'acme', model: 'deep-2' }, presets,
    tickets: [
      { id: 'A', title: '实现接口', status: 'PENDING', dependsOn: [], attempt: 0, agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: '' } },
      { id: 'RV', title: '审查接口', kind: 'review', status: 'PENDING', dependsOn: ['A'], attempt: 0, agent: 'reviewer', route: { provider: '', model: '', reasoningEffort: '' } },
      { id: 'S', title: '汇总', status: 'PENDING', dependsOn: ['RV'], attempt: 0, agent: 'implementer', route: { provider: 'acme', model: 'deep-2', reasoningEffort: '' } },
    ],
  }
}
// Dashboard (data, selectedKey, error, lastRead), then PlanReview: owners,
// routes, catalog, busy, error, confirmDiscard, checked, expanded, bulk,
// hovered, pinnedRevision, pinnedIds, collapsedMembers, ticketRoutes,
// effortNotice, clones.
function review(clones) {
  const run = stagedRun()
  const host = loadHost([{ runs: [run], selected: run }, run.key, '', null, null, null, catalog, false, '', false,
    new Set(), null, null, null, run.revision, run.tickets.map((t) => t.id), new Set(), new Map(), '', clones])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  return { host, pane, review: find(pane, (n) => n.props['data-dag-review'] !== undefined) }
}

test('plan review separates templates from Worker instances and adds a parallel model clone', () => {
  const { host, review: plan } = review([])
  const block = find(plan, (n) => n.props['aria-label'] === 'Agent 模板与执行实例')
  assert.match(text(find(block, (n) => n.props.className === 'dtd-member-head')), /Agent 模板.*Worker 实例/)
  const add = find(plan, (n) => n.props['data-dag-add-clone'] === 'RV')
  assert.equal(text(add), '+ 添加并行模型')
  add.props.onClick()
  const next = JSON.parse(JSON.stringify(host.sets.findLast((v) => typeof v === 'function')([])))
  assert.deepEqual(next, [{ id: 'RV-m2', cloneOf: 'RV', provider: '', model: '', reasoningEffort: '' }])
  // A second clone gets the next free ID.
  const again = host.sets.findLast((v) => typeof v === 'function')(next)
  assert.equal(again.at(-1).id, 'RV-m3')
})

test('cloned instances have their own model and effort, can be removed, and are approved with cloneOf', () => {
  const clones = [
    { id: 'RV-m2', cloneOf: 'RV', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'A-m2', cloneOf: 'A', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
  ]
  const { host, pane, review: plan } = review(clones)
  assert.match(text(plan), /3 项任务 · 2 条依赖 · 2 个并行模型实例/)
  const clone = find(plan, (n) => n.props['data-dag-clone'] === 'RV-m2')
  assert.equal(clone.props['data-dag-clone-of'], 'RV')
  assert.equal(find(clone, (n) => n.props['aria-label'] === 'RV-m2 的模型').props['data-dag-model-value'], JSON.stringify(['acme', 'deep-2']))
  const effort = find(clone, (n) => n.props['aria-label'] === 'RV-m2 的思考强度')
  assert.equal(effort.props.value, 'high')
  effort.props.onChange({ target: { value: '' } })
  const changed = JSON.parse(JSON.stringify(host.sets.findLast((v) => typeof v === 'function')(clones)))
  assert.equal(changed[0].reasoningEffort, '')
  assert.equal(changed[1].model, 'fast-1', 'other clones are untouched')
  assert.match(text(find(clone, (n) => n.props['data-dag-clone-notice'] === 'RV')), /各模型独立出具报告/)
  assert.match(text(find(plan, (n) => n.props['data-dag-clone-notice'] === 'A')), /会修改代码.*容易互相冲突/)
  find(clone, (n) => n.props['aria-label'] === '移除并行实例 RV-m2').props.onClick()
  assert.deepEqual(host.sets.findLast((v) => typeof v === 'function')(clones).map((c) => c.id), ['A-m2'])

  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  const [url, body] = host.posts[0]
  assert.equal(url, 'api/agent-teams.approve')
  assert.deepEqual(body.choices, [
    { id: 'A', agent: 'implementer', provider: 'acme', model: 'deep-2', reasoningEffort: '' },
    { id: 'A-m2', cloneOf: 'A', agent: 'implementer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'RV', agent: 'reviewer', provider: '', model: '', reasoningEffort: '' },
    { id: 'RV-m2', cloneOf: 'RV', agent: 'reviewer', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'S', agent: 'implementer', provider: 'acme', model: 'deep-2', reasoningEffort: '' },
  ])
})

test('manifest fan-out siblings show their parallel position and model label', () => {
  const run = stagedRun()
  run.tickets = [
    { ...run.tickets[1], id: 'RV-1', fanoutFrom: 'RV', instanceLabel: 'acme/deep-2' },
    { ...run.tickets[1], id: 'RV-2', fanoutFrom: 'RV', instanceLabel: 'acme/fast-1' },
  ].map((t) => ({ ...t, dependsOn: [] }))
  const host = loadHost([{ runs: [run], selected: run }, run.key, '', null, null, null, catalog, false, '', false,
    new Set(), null, null, null, run.revision, run.tickets.map((t) => t.id)])
  const plan = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  assert.equal(text(find(plan, (n) => n.props['data-dag-fanout'] === 'RV' && /2\/2/.test(text(n)))), '并行 2/2 · acme/fast-1')
  assert.match(text(plan), /2 个并行模型实例/)
})

const fanoutCatalog = {
  providers: [
    { id: 'google', name: 'Google', models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', efforts: [{ id: 'high', name: 'High' }] }] },
    { id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', efforts: [{ id: 'high', name: 'High' }] }] },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5', efforts: [] }] },
  ],
  failures: [],
}

function fanoutAuditRun(auditorPreset = { provider: '', model: '', reasoningEffort: '' }) {
  return {
    key: 'f'.repeat(64), runId: 'fanout-audit', parentId: 'session-captain', mode: 'staged', attached: true,
    revision: 'r'.repeat(64), total: 2, counts: { PENDING: 2 },
    captain: { provider: 'google', model: 'gemini-2.5-pro' },
    presets: [
      { id: 'auditor', name: '审计', ...auditorPreset, maxConcurrent: 0 },
    ],
    tickets: [
      {
        id: 'AUD-1', title: '安全审计（Gemini）', kind: 'audit', status: 'PENDING', dependsOn: [], attempt: 0,
        agent: 'auditor', fanoutFrom: 'AUD', instanceLabel: 'google/gemini-2.5-pro',
        route: { provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
      },
      {
        id: 'AUD-2', title: '安全审计（Claude）', kind: 'audit', status: 'PENDING', dependsOn: [], attempt: 0,
        agent: 'auditor', fanoutFrom: 'AUD', instanceLabel: 'anthropic/claude-opus-4-6',
        route: { provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
      },
    ],
  }
}

function renderReviewRun(run, { routes = null, ticketRoutes = new Map(), clones = [] } = {}) {
  const host = loadHost([
    { runs: [run], selected: run }, run.key, '', null,
    null, routes, fanoutCatalog, false, '', false,
    new Set(), null, null, null, run.revision, run.tickets.map((t) => t.id),
    new Set(), ticketRoutes, '', clones,
  ])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  return { host, pane, review: find(pane, (n) => n.props['data-dag-review'] !== undefined) }
}

test('manifest multi-model fan-out preserves distinct t.route in PlanReview pickers and approve choices', () => {
  const run = fanoutAuditRun()
  const { host, pane } = renderReviewRun(run)

  const row1 = find(pane, (n) => n.props['data-dag-ticket-route'] === 'AUD-1')
  const row2 = find(pane, (n) => n.props['data-dag-ticket-route'] === 'AUD-2')
  assert.equal(
    find(row1, (n) => n.props['aria-label'] === 'AUD-1 的模型').props['data-dag-model-value'],
    JSON.stringify(['google', 'gemini-2.5-pro']),
  )
  assert.equal(
    find(row2, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'],
    JSON.stringify(['anthropic', 'claude-opus-4-6']),
  )
  assert.equal(find(row2, (n) => n.props['aria-label'] === 'AUD-2 的思考强度').props.value, 'high')
  assert.equal(find(row2, (n) => n.props.className === 'dtd-ticket-route').props['data-overridden'], true)
  assert.ok(find(row2, (n) => n.props['aria-label'] === 'AUD-2 恢复继承'))

  // Cloning AUD-2 seeds the clone from AUD-2's own route, not AUD-1's.
  host.sets.length = 0
  find(row2, (n) => n.props['data-dag-add-clone'] === 'AUD-2').props.onClick()
  const nextClones = JSON.parse(JSON.stringify(host.sets.findLast((v) => typeof v === 'function')([])))
  assert.deepEqual(nextClones, [
    { id: 'AUD-2-m2', cloneOf: 'AUD-2', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])

  // Approving sends each sibling's own distinct route and memberDefaults for the template.
  find(pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  assert.equal(host.posts.length, 1)
  const [url, body] = host.posts[0]
  assert.equal(url, 'api/agent-teams.approve')
  assert.deepEqual(body.choices, [
    { id: 'AUD-1', agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'AUD-2', agent: 'auditor', provider: 'anthropic', model: 'claude-opus-4-6', reasoningEffort: 'high' },
  ])
  assert.deepEqual(body.memberDefaults, [
    { agent: 'auditor', provider: '', model: '', reasoningEffort: '' },
  ])
})

test('clicking 恢复继承 on a manifest fan-out sibling clears its override back to the template route', () => {
  const run = fanoutAuditRun({ provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' })
  const initial = renderReviewRun(run)

  // AUD-1 matches the auditor template default; AUD-2 carries a manifest override.
  const row1Before = find(initial.pane, (n) => n.props['data-dag-ticket-route'] === 'AUD-1')
  const row2Before = find(initial.pane, (n) => n.props['data-dag-ticket-route'] === 'AUD-2')
  assert.equal(find(row1Before, (n) => n.props.className === 'dtd-ticket-route').props['data-overridden'], false)
  assert.equal(find(row2Before, (n) => n.props.className === 'dtd-ticket-route').props['data-overridden'], true)

  // Changing the template route updates inheriting AUD-1 without clobbering AUD-2.
  const editedTemplate = renderReviewRun(run, {
    routes: { auditor: { provider: 'openai', model: 'gpt-5', reasoningEffort: '' } },
  })
  assert.equal(
    find(editedTemplate.pane, (n) => n.props['aria-label'] === 'AUD-1 的模型').props['data-dag-model-value'],
    JSON.stringify(['openai', 'gpt-5']),
  )
  assert.equal(
    find(editedTemplate.pane, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'],
    JSON.stringify(['anthropic', 'claude-opus-4-6']),
  )

  // Clicking 恢复继承 on AUD-2 writes an explicit inherit marker into ticketRoutes.
  initial.host.sets.length = 0
  find(row2Before, (n) => n.props['aria-label'] === 'AUD-2 恢复继承').props.onClick()
  const clearedMap = initial.host.sets.find((v) => typeof v === 'function')(new Map())
  const afterClear = renderReviewRun(run, { ticketRoutes: clearedMap })
  const row2After = find(afterClear.pane, (n) => n.props['data-dag-ticket-route'] === 'AUD-2')
  assert.equal(find(row2After, (n) => n.props.className === 'dtd-ticket-route').props['data-overridden'], false)
  assert.equal(find(row2After, (n) => n.props['aria-label'] === 'AUD-2 恢复继承'), undefined)
  assert.equal(
    find(row2After, (n) => n.props['aria-label'] === 'AUD-2 的模型').props['data-dag-model-value'],
    JSON.stringify(['google', 'gemini-2.5-pro']),
  )
  find(afterClear.pane, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  assert.deepEqual(afterClear.host.posts[0][1].choices, [
    { id: 'AUD-1', agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
    { id: 'AUD-2', agent: 'auditor', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: '' },
  ])
})

test('fan-out pills carry full tooltip text and constrain width with ellipsis clipping', () => {
  const run = fanoutAuditRun()
  const { pane } = renderReviewRun(run)
  const pill1 = find(pane, (n) => n.props['data-dag-fanout'] === 'AUD' && /1\/2/.test(text(n)))
  const pill2 = find(pane, (n) => n.props['data-dag-fanout'] === 'AUD' && /2\/2/.test(text(n)))
  assert.equal(text(pill1), '并行 1/2 · google/gemini-2.5-pro')
  assert.equal(text(pill2), '并行 2/2 · anthropic/claude-opus-4-6')
  assert.match(pill1.props.title, /并行 1\/2 · google\/gemini-2\.5-pro/)
  assert.match(pill2.props.title, /并行 2\/2 · anthropic\/claude-opus-4-6/)

  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  const depPillRule = source.match(/\.dtd-dep-pill\s*\{([^}]+)\}/)
  assert.ok(depPillRule, '.dtd-dep-pill CSS rule exists')
  assert.match(depPillRule[1], /max-width:\s*100%/)
  assert.match(depPillRule[1], /overflow:\s*hidden/)
  assert.match(depPillRule[1], /text-overflow:\s*ellipsis/)
  assert.match(depPillRule[1], /min-width:\s*0/)
  assert.doesNotMatch(depPillRule[1], /display:\s*inline-flex/, 'text-overflow: ellipsis requires a block container')
})
