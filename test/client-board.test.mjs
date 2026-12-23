import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

// Renders the browser entry without DSH or a DOM: a stand-in React builds a
// plain element tree, and the first useState calls receive seeded values.
function loadSlots(seeds) {
  let definition
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (d) => (definition = d) } } })
  const queue = [...seeds]
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [queue.length ? queue.shift() : typeof init === 'function' ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useEffect: () => {},
  }
  const slots = {}
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: { inject: (_, fn) => fn(), register: (meta, component) => (slots[meta.name] = component) },
  })
  return slots
}
const loadBoard = (seeds) => loadHost(seeds).slots['sidebar.right.pane.tab'].component

test('worker telemetry distinguishes a soft warning from a confirmed or unconfirmed stop', () => {
  const life = { attempt: 1, startedAt: 1000, lastActivityAt: 2000, lastActivityKind: 'tool',
    softTimeoutAt: 3000, softTimeoutReason: 'inactivity', stopRequestedAt: null, stoppedAt: null, stopError: null }
  const running = boardFor([{ id: 'A', status: 'RUNNING', livePhase: { stage: 'agent' }, workerLifecycle: life }])
  assert.match(text(running), /最近活动：/)
  assert.match(text(running), /工单仍在运行/)
  const stopped = boardFor([{ id: 'A', status: 'NEEDS_ATTENTION', workerLifecycle: { ...life, stopRequestedAt: 4000, stoppedAt: 5000 } }])
  assert.match(text(stopped), /已停止 · 可重试/)
  const uncertain = boardFor([{ id: 'A', status: 'NEEDS_ATTENTION', workerLifecycle: { ...life, stopRequestedAt: 4000, stopError: 'unconfirmed' } }])
  assert.match(text(uncertain), /停止未确认/)
})

// Loads the entry with the conversation right-sidebar and settings services
// present. Effects run immediately and fetch only records the URL it was asked for.
// respond(url) may answer a GET; by default reads never settle. Timers are
// recorded, not run, so a test fires each scheduled poll itself.
function loadHost(seeds, { expanded = false, config = { status: 'loading' }, respond, postRespond, document, clock } = {}) {
  let definition
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  const urls = []
  const posts = []
  const postHeaders = []
  const timers = []
  const intervals = []
  const cleanups = []
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    ...(document && { document }),
    // clock.now is what the page reads as the current time.
    ...(clock && {
      Date: class extends Date {
        static now() {
          return clock.now
        }
      },
    }),
    setInterval: (fn, ms) => intervals.push({ fn, ms, cleared: false }),
    clearInterval: (id) => {
      if (intervals[id - 1]) intervals[id - 1].cleared = true
    },
    fetch: (url, init) => {
      urls.push(url)
      let pending
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push([url, body])
        postHeaders.push(init.headers)
        pending = postRespond ? postRespond(url, body) : new Promise(() => {})
      } else {
        pending = respond ? respond(url) : new Promise(() => {})
      }
      // A test that fires the page's request timeout must see the same AbortError
      // a browser would raise, or a hung poll can never recover in this harness.
      const signal = init?.signal
      if (!signal) return pending
      const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
      const untilAborted = (promise) => {
        if (signal.aborted) return Promise.reject(aborted())
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(aborted())
          signal.addEventListener('abort', onAbort, { once: true })
          Promise.resolve(promise).then(
            (value) => {
              signal.removeEventListener('abort', onAbort)
              resolve(value)
            },
            (error) => {
              signal.removeEventListener('abort', onAbort)
              reject(error)
            },
          )
        })
      }
      // Headers can arrive before the body. Aborting the request must also
      // reject a still-pending json(), the same way a browser does.
      return untilAborted(pending).then((value) => {
        if (!value || typeof value.json !== 'function') return value
        const orig = value.json.bind(value)
        return { ...value, json: () => untilAborted(orig()) }
      })
    },
    setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
    clearTimeout: (id) => {
      if (timers[id - 1]) timers[id - 1].cleared = true
    },
    AbortController,
    URLSearchParams,
    structuredClone,
  })
  const queue = [...seeds]
  // Every state update is recorded so a test can inspect what an interaction would set;
  // indexed also names the hook (in call order) each update belongs to.
  const sets = []
  const indexed = []
  let hook = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => {
      const at = hook++
      return [
        queue.length ? queue.shift() : typeof init === 'function' ? init() : init,
        (value) => (sets.push(value), indexed.push([at, value])),
      ]
    },
    useRef: (current) => ({ current }),
    useEffect: (fn) => {
      const cleanup = fn()
      if (cleanup) cleanups.push(cleanup)
    },
  }
  const host = {
    intervals,
    cleanups,
    seed: (more) => queue.push(...more),
    tabs: [],
    opened: [],
    slots: {},
    urls,
    posts,
    postHeaders,
    sets,
    indexed,
    timers,
    injected: [],
    namespaces: [],
    saved: [],
    sessions: [],
    definitions: [],
  }
  // Timers still waiting to fire.
  host.pending = () => timers.filter((t) => !t.cleared && !t.fired)
  host.fire = (timer) => ((timer.fired = true), timer.fn())
  const slots = {
    inject: (_, fn) => fn(),
    register: (meta, component) => (host.slots[meta.name] = { meta, component }),
  }
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots,
    inject(names, fn) {
      host.injected.push(names)
      fn({
        effect: (f) => f(),
        slots,
        sidebarRightTabs: { register: (definition) => (host.tabs.push(definition), () => {}) },
        sidebarRight: {
          openTab: (kind) => host.opened.push(kind),
          openResource: (address, options) => host.opened.push([address, options?.kind]),
          isExpanded: () => expanded,
        },
        sessions: {
          refreshSubagents: async (parent) => host.sessions.push(['refresh', parent]),
          subagentAddress: () => undefined,
          openSubagent: (address) => host.sessions.push(['open', { ...address }]),
        },
        get: () => undefined,
        uiConversation: { events: { register: (d) => (host.definitions.push(d), () => {}) } },
        configForms: {
          get: (ns) => (
            host.namespaces.push(ns),
            {
              getSnapshot: () => config,
              subscribe: () => () => {},
              mutate: async (ops, revision) => (host.saved.push([ops, revision]), true),
            }
          ),
        },
      })
    },
  })
  host.renderSlot = (name, props) => {
    const { meta, component } = host.slots[name]
    return render({ type: component, props: { ...props, ...meta.inject?.(props.sessionId) }, children: [] })
  }
  return host
}

// Editor state order: edit draft, notice, busy, model catalog, picked preset index.
// Only the picked preset shows its fields.
// search seeds the model pickers that follow, in render order: [open, query] each.
function editorFor(value, catalog, picked = 0, search = []) {
  const Panel = loadSlots([null, null, false, catalog, picked, ...search])['plugins.row.config']
  const form = { state: { status: 'ready', value, writable: true, revision: 1 }, mutate: async () => true }
  return render({ type: Panel, props: { view: 'detail', form }, children: [] })
}

function render(node) {
  if (Array.isArray(node)) return node.map(render).filter((n) => n !== null)
  if (node === null || node === undefined || node === false || node === true) return null
  if (typeof node !== 'object') return String(node)
  if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }))
  return { type: node.type, props: node.props, children: render(node.children) }
}

const text = (node) =>
  typeof node === 'string' ? node : node.type === 'style' ? '' : node.children.map(text).join('')
function findAll(node, match, out = []) {
  if (typeof node === 'string') return out
  if (match(node)) out.push(node)
  for (const child of node.children) findAll(child, match, out)
  return out
}
const find = (node, match) => findAll(node, match)[0]

function boardFor(tickets, opts) {
  return boardHost(tickets, opts).root
}

// Renders the progress board and keeps the host so a test can read state updates.
// hovered seeds the dependency map's hovered ticket (RunProgress hook 7, after
// Dashboard's four hooks and the filter and two fold states).
function boardHost(tickets, { hovered, selected: picked, mode = 'active', page, filter, memberKey, threadId, width, listOpen, verificationActivity, runDiagnosis } = {}) {
  const counts = {}
  for (const t of tickets) counts[t.status] = (counts[t.status] ?? 0) + 1
  const selected = {
    key: 'k'.repeat(64),
    runId: 'hello-01',
    repoName: 'playground',
    specId: 'hello',
    integrationRef: 'refs/heads/integration/hello-01',
    mode,
    complete: false,
    total: tickets.length,
    counts,
    verificationActivity,
    runDiagnosis,
    tickets: tickets.map((t) => ({ dependsOn: [], attempt: 0, ...t })),
  }
  const seeds = [{ runs: [selected], selected }, selected.key]
  if (page === 'collaboration' || hovered !== undefined || picked !== undefined || listOpen !== undefined)
    seeds.push('', null, null, 'all', listOpen ?? false, true, hovered ?? null, picked ?? null)
  if (page === 'collaboration') seeds.push(null, memberKey ?? '', threadId ?? '', width ?? 0)
  const host = loadHost(seeds)
  const Dashboard = host.slots['sidebar.right.pane.tab'].component
  return { host, root: render({ type: Dashboard, props: {}, children: [] }) }
}

// Declarations of every style rule whose selector list names exactly selector.
function cssFor(root, selector) {
  const css = text(find(root, (n) => n.type === 'style').children[0])
  return css
    .split('}')
    .map((rule) => rule.split('{'))
    .filter(([selectors]) => selectors.split(',').some((s) => s.trim() === selector))
    .map(([, body]) => body.trim())
}

const sample = [
  { id: 'A', title: 'Greeting', status: 'INTEGRATED', attempt: 1 },
  { id: 'C', title: 'Normalize', status: 'RUNNING', attempt: 1, livePhase: { stage: 'agent' } },
  { id: 'B', title: 'Welcome', status: 'PENDING', dependsOn: ['A', 'C'] },
]

test('board keeps the expandable ticket rows and the integrated progress value', () => {
  const folded = boardFor(sample)
  assert.equal(find(folded, (n) => n.props['data-dag-ticket'] === 'A'), undefined)
  const root = boardFor(sample, { listOpen: true })
  const row = (id) => find(root, (n) => n.props['data-dag-ticket'] === id)
  assert.match(text(row('A')), /已集成/)
  assert.match(text(row('C')), /执行中/)
  assert.match(text(row('B')), /等待依赖/)
  const progress = find(root, (n) => n.type === 'progress')
  assert.equal(progress.props['aria-label'], '已集成工单')
  assert.equal(progress.props.value, 1)
  assert.equal(progress.props.max, 3)
})

test('the progress board and the plan review open with the full run ID as their title', () => {
  const title = (root) => find(root, (n) => n.props['data-dag-run-title'] !== undefined)
  const progress = title(boardFor(sample))
  assert.equal(progress?.type, 'h3')
  assert.equal(text(progress), '工单 · hello-01')
  const selected = reviewRun()
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  assert.equal(text(title(pane)), '工单 · plan')
  assert.equal(findAll(pane, (n) => n.props['data-dag-run-title'] !== undefined).length, 1)
})

test('only a working ticket spins; the others show a still icon in their state colour', () => {
  const root = boardFor([
    { id: 'A', status: 'INTEGRATED' },
    { id: 'C', status: 'RUNNING', livePhase: { stage: 'agent' } },
    { id: 'Q', status: 'SUBMITTED' },
    { id: 'M', status: 'SUBMITTED', livePhase: { stage: 'merge' } },
    { id: 'R', status: 'PENDING' },
    { id: 'X', status: 'NEEDS_ATTENTION' },
  ])
  const node = (id) => find(root, (n) => n.props['data-dag-node'] === id)
  const icon = (id) => {
    const head = find(node(id), (n) => n.props.className === 'dtd-node-head')
    if (find(head, (n) => n.props.className === 'dtd-spin')) return 'spin'
    return find(head, (n) => n.props.className === 'dtd-status')?.props['data-tone'] ?? null
  }
  assert.deepEqual(
    ['A', 'C', 'Q', 'M', 'R', 'X'].map((id) => [id, node(id).props['data-tone'], icon(id)]),
    [
      ['A', 'done', 'done'],
      ['C', 'work', 'spin'],
      ['Q', 'wait', 'wait'],
      ['M', 'work', 'spin'],
      ['R', 'wait', 'wait'],
      ['X', 'blocked', 'blocked'],
    ],
  )
  const legend = text(find(root, (n) => n.props['data-dag-legend'] !== undefined))
  for (const part of ['进行中 2', '等待 2']) assert.ok(legend.includes(part), legend)
  const spin = find(node('C'), (n) => n.props.className === 'dtd-spin')
  assert.equal(spin.type, 'svg', 'working spinner renders as a crisp SVG ring')
  assert.ok(find(spin, (n) => n.type === 'circle' && n.props.className === 'dtd-spin-track'))
  assert.ok(find(spin, (n) => n.type === 'path' && n.props.className === 'dtd-spin-arc'))
})

test('locked tickets show a padlock glyph and cancelled tickets show a cross glyph', () => {
  const active = boardFor([
    { id: 'A', status: 'INTEGRATED' },
    { id: 'C', status: 'RUNNING', livePhase: { stage: 'agent' } },
    { id: 'L', status: 'PENDING', dependsOn: ['C'] },
    { id: 'R', status: 'PENDING', dependsOn: ['A'] },
    { id: 'Q', status: 'SUBMITTED' },
    { id: 'K', status: 'CANCELLED' },
  ])
  const glyph = (tree, id) => {
    const node = find(tree, (n) => n.props['data-dag-node'] === id)
    const svg = find(node, (n) => n.props.className === 'dtd-status')
    return svg ? [svg.props['data-tone'], svg.props['data-dag-glyph'], find(svg, (n) => n.type === 'path')?.props.d] : null
  }
  assert.equal(glyph(active, 'L')[0], 'wait')
  assert.equal(glyph(active, 'L')[1], 'locked')
  assert.equal(glyph(active, 'R')[1], 'wait')
  assert.equal(glyph(active, 'Q')[1], 'wait')
  assert.notEqual(glyph(active, 'L')[2], glyph(active, 'R')[2], 'locked padlock differs from unlocked wait clock')
  assert.equal(glyph(active, 'K')[0], 'neutral')
  assert.equal(glyph(active, 'K')[1], 'cancelled')

  const cancelledRun = boardFor(
    [
      { id: 'A', status: 'INTEGRATED' },
      { id: 'P', status: 'PENDING', dependsOn: ['A'] },
      { id: 'K', status: 'CANCELLED' },
    ],
    { mode: 'cancelled' },
  )
  assert.equal(glyph(cancelledRun, 'P')[0], 'neutral')
  assert.equal(glyph(cancelledRun, 'P')[1], 'cancelled')
  assert.equal(glyph(cancelledRun, 'K')[1], 'cancelled')
  assert.ok(cssFor(active, '.dtd-status[data-dag-glyph=cancelled]').length > 0)
})

test('the progress board keeps only useful text: one summary block, one-line tickets, no poll notes', () => {
  const tickets = [
    { id: 'A', title: '实现问候函数', status: 'INTEGRATED', attempt: 1 },
    { id: 'T', title: '补测试', status: 'RUNNING', dependsOn: ['A'], attempt: 1, livePhase: { stage: 'agent' } },
    { id: 'R', title: '重试过的', status: 'RUNNING', attempt: 2, livePhase: { stage: 'agent' } },
    { id: 'D', title: '写文档', status: 'PENDING', dependsOn: ['T'], attempt: 0 },
  ]
  const root = boardFor(tickets, { listOpen: true })
  const all = text(root)
  // 1, 2: no poll note and no manual refresh button.
  assert.doesNotMatch(all, /秒检查|刷新进度/)
  // 3: the captain card, run card and progress merge into one block that names the captain once.
  const blocks = findAll(root, (n) => n.props.className === 'dtd-block').map((n) => n.props['aria-label'])
  assert.deepEqual(blocks.slice(0, 1), ['运行概况'])
  assert.ok(!blocks.includes('总进度') && !blocks.includes('运行') && !blocks.includes('队长'), blocks.join())
  assert.equal(text(find(root,n=>n.props['aria-label']==='运行概况')).match(/队长/g)?.length ?? 0, 1)
  assert.doesNotMatch(all, /队长会话 · 派工与集成|已集成 1 \/ 4 张工单/)
  const summary = find(root, (n) => n.props['aria-label'] === '运行概况')
  assert.ok(find(summary, (n) => n.props['data-dag-bar'] !== undefined))
  assert.ok(find(summary, (n) => n.props['data-dag-captain'] !== undefined))
  // 4: a short map hint.
  assert.match(text(find(root, (n) => n.props['aria-label'] === '依赖图')), /点击节点查看详情/)
  assert.doesNotMatch(all, /上游合入后解锁/)
  // 5: the detail card drops the stage sentence; attempts show only after a retry.
  const detail = text(find(root, (n) => n.props['data-dag-detail'] !== undefined))
  assert.doesNotMatch(detail, /子会话执行中|执行尝试 1/)
  // 6, 7: ticket rows are one line, with no square, no upstream, attempt or stage lines.
  const row = (id) => find(root, (n) => n.props['data-dag-ticket'] === id)
  for (const id of ['A', 'T', 'D']) {
    assert.equal(find(row(id), (n) => n.props.className === 'dtd-dot'), undefined, id)
    assert.doesNotMatch(text(row(id)), /上游：|执行尝试|子会话执行中|等待集成/, id)
  }
  assert.match(text(row('R')), /第 2 次尝试/, 'a retried ticket still says so')
})

test('overall progress shows one segment and one legend entry per state group', () => {
  const root = boardFor(sample)
  const bar = find(root, (n) => n.props['data-dag-bar'] !== undefined)
  const segments = findAll(bar, (n) => n.props['data-dag-segment'] !== undefined)
  assert.deepEqual(
    segments.map((s) => [s.props['data-dag-segment'], s.props.style.flexGrow]),
    [
      ['done', 1],
      ['work', 1],
      ['wait', 1],
    ],
  )
  const legend = text(find(root, (n) => n.props['data-dag-legend'] !== undefined))
  for (const part of ['进行中 1', '等待 1', '执行异常 0', '已集成 1']) assert.ok(legend.includes(part), legend)
})

test('overall progress runs integrated, working, waiting, then needs attention, in bar and legend alike', () => {
  const root = boardFor([
    { id: 'X', status: 'NEEDS_ATTENTION' },
    { id: 'R', status: 'PENDING' },
    { id: 'C', status: 'RUNNING', livePhase: { stage: 'agent' } },
    { id: 'A', status: 'INTEGRATED' },
  ])
  const bar = find(root, (n) => n.props['data-dag-bar'] !== undefined)
  assert.deepEqual(
    findAll(bar, (n) => n.props['data-dag-segment'] !== undefined).map((s) => s.props['data-dag-segment']),
    ['done', 'work', 'wait', 'blocked'],
  )
  const legend = find(root, (n) => n.props['data-dag-legend'] !== undefined)
  assert.deepEqual(
    legend.children.map((entry) => text(entry)),
    ['已集成 1', '进行中 1', '等待 1', '执行异常 1'],
  )
})

test('waiting shows in a neutral grey on the progress board; the plan review map has no orange', () => {
  const root = boardFor(sample, { listOpen: true })
  const pending = cssFor(root, '.dtd-dashboard').join(';').match(/--dtd-pending:([^;]+)/)?.[1]
  assert.ok(pending, 'a --dtd-pending colour is defined')
  assert.match(pending, /^var\(--dsw-alias-text-secondary,#[0-9a-f]{6}\)$/)
  assert.doesNotMatch(pending, /e5a03a|--dtd-wait/)
  const grey = (selector, property) => {
    const rules = cssFor(root, selector)
    assert.ok(rules.length, 'a rule for ' + selector)
    for (const body of rules) {
      assert.match(body, new RegExp(property + ':[^;]*var\\(--dtd-pending\\)'), selector)
      assert.doesNotMatch(body, /--dtd-wait|e5a03a/, selector)
    }
  }
  grey('.dtd-bar [data-dag-segment=wait]', 'background')
  grey('.dtd-progress .dtd-dot[data-tone=wait]', 'background')
  grey('.dtd-progress [data-tone=wait]>.dtd-dot', 'background')
  grey('.dtd-progress .dtd-status[data-tone=wait]', 'stroke')
  grey('.dtd-progress .dtd-badge.wait', 'background')
  grey('.dtd-panel .dtd-progress .dtd-node.dtd-node-compact[data-tone=wait]', 'border-color')
  // The board wraps every one of those in .dtd-progress.
  const progress = find(root, (n) => n.props['aria-label'] === '运行详情')
  assert.match(progress.props.className, /\bdtd-progress\b/)
  assert.ok(find(progress, (n) => n.props['data-dag-bar'] !== undefined))
  assert.ok(find(progress, (n) => n.props['data-dag-map'] !== undefined))
  assert.ok(find(progress, (n) => n.props['data-dag-ticket'] !== undefined))
  // Untouched: the 待确认 pill. The plan review map no longer paints waiting tasks orange.
  assert.match(cssFor(root, '.dtd-pill')[0], /var\(--dtd-wait\)/)
  assert.deepEqual(cssFor(root, '.dtd-panel .dtd-node.dtd-node-compact[data-tone=wait]'), [])
})

test('dependency map lays tickets out left to right by depth with one edge per dependency', () => {
  const root = boardFor(sample)
  const map = find(root, (n) => n.props['data-dag-map'] !== undefined)
  const nodes = Object.fromEntries(
    findAll(map, (n) => n.props['data-dag-node'] !== undefined).map((n) => [n.props['data-dag-node'], n]),
  )
  assert.deepEqual(Object.keys(nodes).sort(), ['A', 'B', 'C'])
  assert.equal(nodes.A.props.style.left, nodes.C.props.style.left)
  assert.ok(nodes.B.props.style.left > nodes.A.props.style.left)
  assert.notEqual(nodes.A.props.style.top, nodes.C.props.style.top)
  assert.equal(nodes.A.props['data-tone'], 'done')
  assert.equal(nodes.C.props['data-tone'], 'work')
  assert.equal(nodes.B.props['data-tone'], 'wait')
  assert.equal(findAll(map, (n) => n.props['data-dag-edge'] !== undefined).length, 2)
})

test('ticket detail defaults to the most urgent ticket and names its neighbours', () => {
  const running = text(find(boardFor(sample), (n) => n.props['data-dag-detail'] !== undefined))
  assert.match(running, /C/)
  assert.match(running, /解锁 B/)

  const blocked = boardFor([
    ...sample.slice(0, 2),
    { id: 'B', title: 'Welcome', status: 'NEEDS_ATTENTION', dependsOn: ['A', 'C'], message: 'verify failed' },
  ])
  const detail = find(blocked, (n) => n.props['data-dag-detail'] !== undefined)
  assert.equal(detail.props['data-dag-detail'], 'B')
  assert.match(text(detail), /上游 A、C/)
  assert.match(text(detail), /无下游工单/)
  assert.match(text(blocked), /执行异常 1/)
})

test('dispatch recovery details distinguish uncertain activation from a safe replay', () => {
  const ticket = { id: 'A', status: 'NEEDS_ATTENTION', dispatch: { phase: 'launch_requested', outcome: 'uncertain' } }
  const uncertain = boardFor([ticket])
  const detail = find(uncertain, (n) => n.props['data-dag-detail'] === 'A')
  assert.match(text(detail), /启动结果待核对，未重复派工/)
  assert.doesNotMatch(text(detail), /已安全重排/)
  const safe = boardFor([{ ...ticket, status: 'PENDING', dispatch: { phase: 'workspace_ready', outcome: 'not_started' } }])
  assert.match(text(safe), /确认未启动，已安全重排/)
})

test('ticket detail notes files changed outside the declared ones, without treating it as a failure', () => {
  const board = boardFor([
    {
      id: 'A',
      title: 'Core',
      status: 'NEEDS_ATTENTION',
      dependsOn: [],
      message: 'verify failed',
      undeclaredFiles: { sourceSha: 'a'.repeat(40), files: ['src/main.js', 'README.md'] },
    },
  ])
  const note = find(board, (n) => n.props['data-dag-undeclared'] !== undefined)
  assert.equal(note.props['data-dag-undeclared'], 'A')
  assert.match(text(note), /声明以外的文件（仅提示，不影响集成）：src\/main\.js、README\.md/)
  assert.equal(find(boardFor(sample), (n) => n.props['data-dag-undeclared'] !== undefined), undefined)
})

test('ticket detail shows bounded mailbox history with participant attempts and terminal status', () => {
  const board = boardFor([{ id: 'A', title: 'Core', status: 'RUNNING', dependsOn: [], mailbox: [{
    id: 'thread-1', sender: { kind: 'ticket', ticketId: 'A', attempt: 1 }, recipient: { kind: 'captain' },
    question: '<script>untrusted question</script>', answer: 'Keep the old field.', status: 'closed', truncated: true,
  }] }])
  const pane = find(board, (n) => n.props['data-dag-mailbox'] === 'A')
  assert.equal(pane.type, 'details')
  assert.match(text(pane), /工单问答（1）/)
  assert.match(text(pane), /A · 第 1 次 → 队长 · 已回复 · 执行已结束/)
  assert.match(text(pane), /答：Keep the old field/)
  assert.match(text(pane), /内容已截短 · thread-1/)
  assert.equal(find(pane, (n) => n.type === 'script'), undefined, 'peer content is rendered as text')
  assert.equal(find(boardFor(sample), (n) => n.props['data-dag-mailbox'] !== undefined), undefined)
})

test('focusing a ticket highlights its whole upstream and downstream chain and dims the rest', () => {
  const { root } = boardHost(
    [
      { id: 'A', status: 'INTEGRATED' },
      { id: 'B', status: 'RUNNING', dependsOn: ['A'], livePhase: { stage: 'agent' } },
      { id: 'C', status: 'PENDING', dependsOn: ['B'] },
      { id: 'X', status: 'PENDING' },
    ],
    { hovered: 'B' },
  )
  const map = find(root, (n) => n.props['data-dag-map'] !== undefined)
  const dim = Object.fromEntries(
    findAll(map, (n) => n.props['data-dag-node'] !== undefined).map((n) => [n.props['data-dag-node'], n.props['data-dim']]),
  )
  assert.deepEqual(dim, { A: false, B: false, C: false, X: true })
  const active = findAll(map, (n) => n.props['data-dag-edge'] !== undefined).map((p) => p.props['data-active'])
  assert.deepEqual(active, [true, true])
})

const chainTickets = [
  { id: 'A', status: 'INTEGRATED' },
  { id: 'B', status: 'RUNNING', dependsOn: ['A'], livePhase: { stage: 'agent' } },
  { id: 'C', status: 'PENDING', dependsOn: ['B'] },
  { id: 'X', status: 'PENDING' },
  { id: 'Y', status: 'PENDING', dependsOn: ['X'] },
]
const mapState = (root) => {
  const map = find(root, (n) => n.props['data-dag-map'] !== undefined)
  return {
    dim: Object.fromEntries(
      findAll(map, (n) => n.props['data-dag-node'] !== undefined).map((n) => [n.props['data-dag-node'], n.props['data-dim']]),
    ),
    edges: Object.fromEntries(
      findAll(map, (n) => n.props['data-dag-edge'] !== undefined).map((p) => [p.props['data-dag-edge'], p.props['data-active']]),
    ),
    detail: find(root, (n) => n.props['data-dag-detail'] !== undefined).props['data-dag-detail'],
  }
}

test('hovering or focusing a node highlights its chain, dims the rest and drives the detail card', () => {
  const { host, root } = boardHost(chainTickets)
  // Nothing hovered: no node or edge is dimmed, and the detail card still shows the most urgent ticket.
  assert.deepEqual(mapState(root), {
    dim: { A: false, B: false, C: false, X: false, Y: false },
    edges: { 'A>B': undefined, 'B>C': undefined, 'X>Y': undefined },
    detail: 'B',
  })
  const unhovered = find(root, (n) => n.props['data-dag-map'] !== undefined)
  assert.equal(findAll(unhovered, (n) => n.props['data-dim'] === true).length, 0)
  assert.equal(findAll(unhovered, (n) => n.props['data-active'] === false).length, 0)
  const node = find(root, (n) => n.props['data-dag-node'] === 'Y')
  node.props.onMouseEnter()
  node.props.onMouseLeave()
  node.props.onFocus()
  node.props.onBlur()
  assert.deepEqual(
    host.indexed.filter(([at]) => at === 8),
    [
      [8, 'Y'],
      [8, null],
      [8, 'Y'],
      [8, null],
    ],
  )
  // While Y is hovered its chain lights up and the detail card follows it.
  assert.deepEqual(mapState(boardHost(chainTickets, { hovered: 'Y' }).root), {
    dim: { A: true, B: true, C: true, X: false, Y: false },
    edges: { 'A>B': false, 'B>C': false, 'X>Y': true },
    detail: 'Y',
  })
  // Back to nothing hovered restores the default view.
  assert.deepEqual(mapState(boardHost(chainTickets, { hovered: null }).root), mapState(root))
})

test('clicking a node selects it: the detail card and the lit chain follow the selection until clicked again', () => {
  const { host, root } = boardHost(chainTickets)
  const node = (r, id) => find(r, (n) => n.props['data-dag-node'] === id)
  // Nothing selected yet: every node offers a click and reports it is not pressed.
  for (const n of findAll(root, (x) => x.props['data-dag-node'] !== undefined)) {
    assert.equal(typeof n.props.onClick, 'function')
    assert.equal(n.props['aria-pressed'], false)
  }
  node(root, 'Y').props.onClick()
  assert.deepEqual(host.indexed.filter(([at]) => at === 9), [[9, 'Y']], 'a click selects the ticket')

  // Y selected, nothing hovered: Y's detail shows and its chain stays lit.
  const chosen = boardHost(chainTickets, { selected: 'Y' })
  assert.deepEqual(mapState(chosen.root), {
    dim: { A: true, B: true, C: true, X: false, Y: false },
    edges: { 'A>B': false, 'B>C': false, 'X>Y': true },
    detail: 'Y',
  })
  assert.equal(node(chosen.root, 'Y').props['aria-pressed'], true)
  assert.equal(node(chosen.root, 'Y').props['data-selected'], true)
  // Hover still previews another ticket over the selection.
  assert.equal(mapState(boardHost(chainTickets, { selected: 'Y', hovered: 'A' }).root).detail, 'A')
  // Clicking the selected node again clears the selection.
  node(chosen.root, 'Y').props.onClick()
  assert.deepEqual(chosen.host.indexed.filter(([at]) => at === 9), [[9, null]])
  // The hint names the selection and how to clear it.
  const fold = find(chosen.root, (n) => n.props['aria-label'] === '依赖图')
  assert.match(text(fold), /已选中 Y · 再次点击取消/)
  assert.match(text(find(root, (n) => n.props['aria-label'] === '依赖图')), /点击节点查看详情/)
  assert.ok(cssFor(root, '.dtd-node[data-selected=true]').length, 'a selected node has its own outline')
})

test('ticket detail shows a stage stepper and node tooltips name the live stage', () => {
  const root = boardFor([
    { id: 'A', title: 'Greeting', status: 'RUNNING', livePhase: { stage: 'merge' } },
    { id: 'B', status: 'INTEGRATED' },
  ])
  const steps = findAll(
    find(root, (n) => n.props['data-dag-detail'] === 'A'),
    (n) => n.props['data-dag-step'] !== undefined,
  )
  assert.deepEqual(
    steps.map((s) => [s.props['data-dag-step'], s.props['data-state']]),
    [
      ['worktree', 'done'],
      ['launch', 'done'],
      ['agent', 'done'],
      ['receipt', 'done'],
      ['merge', 'current'],
      ['verify', 'todo'],
      ['publish', 'todo'],
      ['cleanup', 'todo'],
    ],
  )
  const node = find(root, (n) => n.props['data-dag-node'] === 'A')
  assert.equal(node.props.title, 'A · Greeting · 执行中 · 候选工作树试合并')
})

test('only active execution shows the double sweep', () => {
  const life = { startedAt: 1, softTimeoutAt: 50, softTimeoutReason: 'inactivity', lastActivityAt: 10 }
  const state = (ticket) => {
    const root = boardFor([{ id: 'A', status: 'RUNNING', livePhase: { stage: 'agent' }, ...ticket }])
    const step = find(root, (n) => n.props['data-dag-step'] === 'agent')
    return [step.props['data-stage-motion'], step.props['aria-current'],
      step.children.some((n) => n?.props?.className === 'dtd-stage-sweep')]
  }
  assert.deepEqual(state({}), ['active', 'step', true])
  assert.deepEqual(state({ workerLifecycle: life }), ['static', 'step', true])
  assert.deepEqual(state({ workerLifecycle: { ...life, lastActivityAt: 60 } }), ['active', 'step', true])
  assert.deepEqual(state({ workerLifecycle: { ...life, softTimeoutReason: 'duration' } }), ['active', 'step', true])
  const question = { id: 'q', status: 'pending', sender: { kind: 'worker', ticketId: 'A', attempt: 1 },
    recipient: { kind: 'captain' }, question: 'Proceed?', answer: null }
  assert.deepEqual(state({ mailbox: [question] }), ['active', 'step', true])
  const withQuestion = boardFor([{ id: 'A', status: 'RUNNING', livePhase: { stage: 'agent' }, mailbox: [question] }])
  assert.match(text(find(withQuestion, (n) => n.props['data-dag-mailbox'] === 'A')), /待回复/)
  assert.deepEqual(state({ workerLifecycle: { stopRequestedAt: 10 } }), ['static', 'step', true])
  for (const ticket of [{ status: 'PENDING' }, { status: 'NEEDS_ATTENTION' }, { status: 'INTEGRATED' },
    { livePhase: { stage: 'verify' } }]) {
    assert.deepEqual(state(ticket), [undefined, undefined, false])
  }
})

test('each live stage sweeps in turn, including cleanup and both verification modes', () => {
  const cases = [
    ['worktree', 'RUNNING'], ['launch', 'RUNNING'], ['agent', 'RUNNING'], ['receipt', 'RUNNING'],
    ['merge', 'SUBMITTED'], ['verify', 'SUBMITTED'], ['train', 'SUBMITTED', 'verify'],
    ['worker', 'SUBMITTED', 'verify'], ['publish', 'PUBLISHING'], ['cleanup', 'INTEGRATED'],
  ]
  for (const [stage, status, step = stage] of cases) {
    const root = boardFor([{ id: 'A', status, livePhase: { stage } }])
    const steps = findAll(root, (n) => n.props['data-dag-step'] !== undefined)
    assert.deepEqual(steps.filter((n) => n.props['data-stage-motion'] === 'active')
      .map((n) => n.props['data-dag-step']), [step])
    assert.equal(steps.find((n) => n.props['data-dag-step'] === step).props['aria-current'], 'step')
  }
  const waiting = boardFor([{ id: 'A', status: 'SUBMITTED', livePhase: { stage: 'verify', queuedForCheck: true } }])
  assert.equal(find(waiting, (n) => n.props['data-dag-step'] === 'verify').props['data-stage-motion'], 'static')
})

test('integrated and waiting tickets show a fully done or untouched stepper', () => {
  const states = (status) => {
    const root = boardFor([{ id: 'A', status, dependsOn: [] }])
    return findAll(root, (n) => n.props['data-dag-step'] !== undefined).map((s) => s.props['data-state'])
  }
  assert.deepEqual(states('INTEGRATED'), [...Array(7).fill('done'), 'todo'])
  assert.deepEqual(states('PENDING'), Array(8).fill('todo'))
})

test('the stepper ends with a cleanup step and the run overview counts cleaned and skipped tickets', () => {
  const root = boardFor([
    { id: 'A', status: 'INTEGRATED', cleanup: 'cleaned' },
    { id: 'B', status: 'INTEGRATED', cleanup: 'skipped', cleanupReason: 'worktree has uncommitted changes' },
    { id: 'C', status: 'INTEGRATED', cleanup: null },
  ])
  const stepsOf = (id) =>
    findAll(
      find(root, (n) => n.props['data-dag-detail'] === id) ?? root,
      (n) => n.props['data-dag-step'] !== undefined,
    )
  const last = stepsOf('A').at(-1)
  assert.equal(last.props['data-dag-step'], 'cleanup')
  assert.equal(text(last), '清理')
  assert.equal(last.props['data-state'], 'done')
  const overview = text(find(root, (n) => n.props['data-dag-cleanup'] !== undefined))
  assert.match(overview, /已清理 1 张 \/ 跳过 1 张（worktree has uncommitted changes：B；详情见各工单的清理步）/)
  // Many skipped tickets fold into one line per reason category, without file lists or paths.
  const many = Array.from({ length: 23 }, (_, i) => ({
    id: 'T' + String(i + 1).padStart(2, '0'),
    status: 'INTEGRATED',
    cleanup: 'skipped',
    cleanupReason: 'worktree has uncommitted local files (ignored: ".env"): /tmp/wt/T' + i,
  }))
  const folded = text(find(boardFor(many), (n) => n.props['data-dag-cleanup'] !== undefined))
  assert.equal(
    folded,
    '已清理 0 张 / 跳过 23 张（worktree has uncommitted local files：T01、T02、T03、T04、T05、T06 等 23 张；详情见各工单的清理步）',
  )
  const skipped = boardFor([{ id: 'B', status: 'INTEGRATED', cleanup: 'skipped', cleanupReason: 'not merged' }])
  const step = findAll(skipped, (n) => n.props['data-dag-step'] === 'cleanup')[0]
  assert.equal(step.props['data-state'], 'skipped')
  assert.match(step.props.title, /not merged/)
  // A run that has not cleaned anything yet shows no cleanup summary.
  assert.equal(find(boardFor(sample), (n) => n.props['data-dag-cleanup'] !== undefined), undefined)
})

test('nodes and the detail card name the ticket member and its model', () => {
  const root = boardFor([
    { id: 'A', title: 'Docs', status: 'RUNNING', agent: 'scribe', model: 'acme/fast-1', livePhase: { stage: 'agent' } },
    { id: 'B', status: 'PENDING', dependsOn: ['A'] },
  ])
  const node = find(root, (n) => n.props['data-dag-node'] === 'A')
  assert.match(text(node), /文书/)
  assert.match(node.props.title, /文书 \/ acme\/fast-1/)
  assert.match(text(find(root, (n) => n.props['data-dag-detail'] === 'A')), /文书 · acme\/fast-1/)
  assert.doesNotMatch(text(find(root, (n) => n.props['data-dag-node'] === 'B')), /默认/)
})

test('ticket detail distinguishes approved and effective routes and explains current-attempt fallback history', () => {
  const approvedRoute = { provider: 'primary', model: 'claude-a', reasoningEffort: 'high' }
  const effectiveRoute = { provider: 'backup', model: 'gemini-b', reasoningEffort: 'low' }
  const ticket = {
    id: 'A', status: 'RUNNING', attempt: 2, agent: 'implementer',
    model: 'primary/claude-a', route: approvedRoute, approvedRoute, effectiveRoute,
    routeHistory: [
      { eventId: 'start', phase: 'initial', route: approvedRoute, skipped: [{ provider: 'down', model: 'old', reason: 'offline' }] },
      { eventId: 'fallback', phase: 'fallback', from: approvedRoute, route: effectiveRoute, reason: 'RATE_LIMIT: retry exhausted' },
    ],
  }
  const root = boardFor([ticket])
  const detail = find(root, (n) => n.props['data-dag-detail'] === 'A')
  assert.match(find(root, (n) => n.props['data-dag-node'] === 'A').props.title, /backup\/gemini-b/)
  assert.match(text(find(detail, (n) => n.props['data-dag-approved-route'] === 'A')), /批准模型：primary\/claude-a · high/)
  assert.match(text(find(detail, (n) => n.props['data-dag-effective-route'] === 'A')), /实际执行：backup\/gemini-b · low/)
  const history = text(find(detail, (n) => n.props['data-dag-route-history'] === 'A'))
  assert.match(history, /第 2 次尝试/)
  assert.match(history, /RATE_LIMIT: retry exhausted/)
  assert.match(history, /启动时跳过：down\/old（offline）/)
  assert.deepEqual(ticket.route, approvedRoute, 'rendering does not replace the approved route')
  const pending = boardFor([{ id: 'P', status: 'PENDING', approvedRoute, effectiveRoute: null, routeHistory: [] }])
  assert.equal(find(pending, (n) => n.props['data-dag-effective-route'] === 'P'), undefined)
})

test('the progress board names members everywhere instead of preset IDs, in review-style blocks', () => {
  const selected = {
    key: 'k'.repeat(64),
    runId: 'named',
    parentId: 'session-captain',
    mode: 'active',
    attached: true,
    total: 3,
    counts: { RUNNING: 1, PENDING: 2 },
    captain: { provider: 'magpie', model: 'auto/claude-opus-5-5' },
    presets: [
      { id: 'implementer', name: '' },
      { id: 'test-writer', name: '写测试的' },
    ],
    tickets: [
      { id: 'A', title: '定义接口', status: 'RUNNING', dependsOn: [], attempt: 1, agent: 'implementer', livePhase: { stage: 'agent' } },
      { id: 'T', title: '编写测试', status: 'PENDING', dependsOn: ['A'], attempt: 0, agent: 'test-writer' },
      { id: 'B', title: '接入客户端', status: 'PENDING', dependsOn: ['A'], attempt: 0, agent: null },
    ],
  }
  const pane = loadHost([{ runs: [selected], selected }, selected.key, '', null, null, 'all', true]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  assert.doesNotMatch(text(pane), /implementer|test-writer|Agent：/, 'no preset ID is shown')
  const row = (id) => text(find(pane, (n) => n.props['data-dag-ticket'] === id))
  assert.match(row('A'), /实现者/, 'a preset without a display name falls back to the built-in name')
  assert.match(row('T'), /写测试的/)
  assert.match(row('B'), /默认成员/)
  const node = (id) => find(pane, (n) => n.props['data-dag-node'] === id)
  assert.match(text(node('A')), /A.*实现者.*定义接口/, 'a map node shows its ID, owner and task')
  assert.match(text(node('T')), /T.*写测试的.*编写测试/)
  assert.match(node('A').props.title, /实现者/)
  assert.doesNotMatch(node('A').props.title, /implementer/)
  assert.match(text(find(pane, (n) => n.props['data-dag-detail'] === 'A')), /实现者 · 宿主默认模型/)
  const colour = (id) =>
    find(node(id), (n) => n.props['data-dag-color'] !== undefined && n.props['data-dag-avatar'] === undefined)?.props[
      'data-dag-color'
    ]
  assert.ok(colour('A') && colour('T') && colour('A') !== colour('T'), 'each member has its own colour')
  const block = (label) => find(pane, (n) => n.props['aria-label'] === label)
  for (const label of ['运行概况', '工单列表', '依赖图']) assert.match(block(label).props.className, /dtd-block/, label)
  assert.ok(find(block('工单列表'), (n) => n.props['aria-label'] === '筛选工单'))
})

const catalog = {
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      models: [
        { id: 'fast-1', name: 'Fast 1', efforts: [], defaultEffort: null },
        { id: 'deep-2', name: 'Deep 2', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
      ],
    },
  ],
  failures: [],
}

test('config page edits the picked preset with model and effort pickers from the host catalog', () => {
  const value = {
    agents: {
      docs: { description: '文档', instructions: 'Docs only.', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
      plain: { instructions: 'Anything.' },
    },
  }
  let section
  const show = (picked, search) => {
    section = find(editorFor(value, catalog, picked, search), (n) => n.props['aria-label'] === 'Agent 模板列表')
  }
  const select = (label) => find(section, (n) => n.type === 'select' && n.props['aria-label'] === label)
  const trigger = (label) => find(section, (n) => n.props.className === 'dtd-model-trigger' && n.props['aria-label'] === label)
  show(0, [true, ''])
  assert.equal(select('docs 的模型'), undefined, 'the preset model is a searchable picker, not a native select')
  const model = trigger('docs 的模型')
  assert.equal(model.props['data-dag-model-value'], JSON.stringify(['acme', 'deep-2']))
  assert.equal(text(model), 'Deep 2⌄')
  const popup = find(section, (n) => n.props.className === 'dtd-model-search' && find(n, (c) => c === model))
  assert.ok(find(popup, (n) => n.type === 'input' && n.props['aria-label'] === 'docs 的模型搜索'))
  for (const label of ['宿主默认', 'Fast 1', 'Deep 2']) assert.match(text(popup), new RegExp(label))
  assert.equal(text(find(popup, (n) => n.props.className === 'dtd-model-provider')), 'Acme')
  const effort = select('docs 的思考强度')
  assert.equal(effort.props.value, 'high')
  assert.match(text(effort), /模型默认/)
  assert.match(text(effort), /High/)
  show(1)
  assert.equal(trigger('docs 的模型'), undefined)
  assert.equal(trigger('plain 的模型').props['data-dag-model-value'], '')
  assert.equal(trigger('plain 的模型').props['aria-expanded'], false)
  assert.equal(select('plain 的思考强度').props.disabled, true)
})

test('a saved model missing from the catalog stays selectable and is flagged', () => {
  const root = editorFor({ agents: { docs: { instructions: 'x', provider: 'gone', model: 'old-1' } } }, catalog, undefined, [true, 'gold1'])
  const model = find(root, (n) => n.props.className === 'dtd-model-trigger' && n.props['aria-label'] === 'docs 的模型')
  assert.equal(model.props['data-dag-model-value'], JSON.stringify(['gone', 'old-1']))
  assert.equal(model.props.title, 'gone/old-1（当前目录中没有）')
  const options = findAll(root, (n) => n.props['data-dag-model-option'] !== undefined)
  assert.deepEqual(options.map((n) => n.props['data-dag-model-option']), [JSON.stringify(['gone', 'old-1'])],
    'a fuzzy query still finds the saved route the catalog no longer lists')
  assert.equal(options[0].props['aria-pressed'], true)
})

const fuzzyCatalog = {
  providers: [
    { id: 'deepseek', name: 'DeepSeek', models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', efforts: [] },
      { id: 'deepseek-v4.1-pro', name: 'DeepSeek-V4.1-Pro', efforts: [] },
    ] },
    { id: 'magpie', name: 'Magpie', models: [
      { id: 'claude-opus-4.5', name: 'Claude Opus 4.5', efforts: [] },
      { id: 'claude-opus-5.5', name: 'Claude Opus 5.5 · Claude Code', efforts: [] },
      { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image', efforts: [] },
      { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', efforts: [] },
      { id: 'o4-mini', name: 'o4 Mini', efforts: [] },
    ] },
    { id: 'magpie-responses', name: 'Magpie · Responses', models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol · ChatGPT', efforts: [] },
      { id: 'gpt-6-mini', name: 'GPT-6 Mini', efforts: [] },
    ] },
  ],
  failures: [],
}

// Opens the primary model picker of one preset with query typed and returns what it lists.
function presetSearch(query, agent = { instructions: 'x' }) {
  const root = editorFor({ agents: { docs: agent } }, fuzzyCatalog, 0, [true, query])
  const popup = find(root, (n) => n.props.className === 'dtd-model-popup')
  return {
    popup,
    keys: findAll(popup, (n) => n.props['data-dag-model-option'] !== undefined).map((n) => n.props['data-dag-model-option']),
    providers: findAll(popup, (n) => n.props.className === 'dtd-model-provider').map(text),
  }
}
const key = (provider, model) => JSON.stringify([provider, model])

test('preset model search keeps the catalog order when the query is empty', () => {
  const { keys, providers } = presetSearch('   ')
  assert.deepEqual(keys, ['', ...fuzzyCatalog.providers.flatMap((p) => p.models.map((m) => key(p.id, m.id)))])
  assert.deepEqual(providers, ['DeepSeek', 'Magpie', 'Magpie · Responses'])
})

test('preset model search matches ordered subsequences such as gpt62, opus55 and ds41f', () => {
  assert.deepEqual(presetSearch('gpt62').keys, [key('magpie', 'gpt-6.2-sol'), key('magpie-responses', 'gpt-6.2-sol')])
  assert.deepEqual(presetSearch('opus55').keys, [key('magpie', 'claude-opus-5.5')])
  assert.deepEqual(presetSearch('ds41f').keys, [key('deepseek', 'deepseek-v4.1-flash')])
  // Only provider and model together contain "resp…mini".
  assert.deepEqual(presetSearch('respmini').keys, [key('magpie-responses', 'gpt-6-mini')])
})

test('preset model search ANDs NFKC-normalized, case-insensitive terms', () => {
  assert.deepEqual(presetSearch('ＤＥＥＰＳＥＥＫ　ｐｒｏ').keys, [key('deepseek', 'deepseek-v4.1-pro')])
  assert.deepEqual(presetSearch(' magpie·RESPONSES  Gpt-6.2 ').keys, [key('magpie-responses', 'gpt-6.2-sol')])
  assert.deepEqual(presetSearch('opus 4.5').keys, [key('magpie', 'claude-opus-4.5')])
})

test('preset model search ranks the best match first, within and across provider groups', () => {
  // Both providers match "flash", but Gemini's word sits earlier, so Magpie moves above DeepSeek.
  const flash = presetSearch('flash')
  assert.deepEqual(flash.providers, ['Magpie', 'DeepSeek'])
  assert.deepEqual(flash.keys, [key('magpie', 'gemini-3.1-flash-image'), key('deepseek', 'deepseek-v4.1-flash')])
  // A word-start match beats a match inside "gemini" in the same group.
  const mini = presetSearch('mini')
  assert.deepEqual(mini.keys, [key('magpie', 'o4-mini'), key('magpie', 'gemini-3.1-flash-image'), key('magpie-responses', 'gpt-6-mini')])
  // An exact model ID outranks a loose subsequence elsewhere.
  assert.equal(presetSearch('gpt-6-mini').keys[0], key('magpie-responses', 'gpt-6-mini'))
})

test('preset model search fuzzy-matches the host default and shows an empty state', () => {
  assert.deepEqual(presetSearch('宿默').keys, [''])
  const none = presetSearch('zzz')
  assert.deepEqual(none.keys, [])
  const status = find(none.popup, (n) => n.props.role === 'status')
  assert.equal(status.props.className, 'dtd-hint')
  assert.equal(text(status), '没有匹配的模型')
  const saved = presetSearch('gone old', { instructions: 'x', provider: 'gone', model: 'old-1' })
  assert.deepEqual(saved.keys, [key('gone', 'old-1')])
})

test('preset primary and fallback models use searchable pickers outside any label', () => {
  const value = { agents: { arch: { instructions: 'x', provider: 'magpie', model: 'gpt-6.2-sol',
    fallbackModels: [{ provider: '', model: '' }, { provider: 'gone', model: 'old-1' }] } } }
  // Seeds: primary closed, first fallback searching "请选", second fallback searching "old-1".
  const root = editorFor(value, fuzzyCatalog, 0, [false, '', true, '请选', true, 'old-1'])
  const preset = find(root, (n) => n.props['data-dag-preset-detail'] === 'arch')
  const searches = findAll(preset, (n) => n.props.className === 'dtd-model-search')
  assert.deepEqual(searches.map((s) => s.children[0].props['aria-label']),
    ['arch 的模型', 'arch 的备选模型 1 的模型', 'arch 的备选模型 2 的模型'])
  assert.deepEqual(searches.map((s) => s.children[0].props['data-dag-model-value']),
    [key('magpie', 'gpt-6.2-sol'), '', key('gone', 'old-1')])
  for (const label of findAll(preset, (n) => n.type === 'label'))
    assert.equal(find(label, (n) => n.props.className === 'dtd-model-search'), undefined, 'no picker sits inside a label')
  const field = find(preset, (n) => n.props.className === 'dtd-model-field')
  assert.equal(text(field.children[0]), '模型')
  assert.equal(field.children[1], searches[0])
  const listed = (search) => findAll(search, (n) => n.props['data-dag-model-option'] !== undefined)
  assert.deepEqual(listed(searches[1]).map(text), ['请选择模型…'])
  assert.deepEqual(listed(searches[2]).map((n) => n.props['data-dag-model-option']), [key('gone', 'old-1')])
  assert.equal(text(listed(searches[2])[0]), 'gone/old-1（当前目录中没有）')
  // The effort select beside each picker is unchanged.
  assert.equal(find(preset, (n) => n.type === 'select' && n.props['aria-label'] === 'arch 的思考强度').type, 'select')
})

test('settings CSS aligns the preset model trigger and keeps its popup under the trigger', () => {
  const root = editorFor({}, { providers: [], failures: [] })
  assert.deepEqual(cssFor(root, '.dtd-panel .dtd-model-field'), ['display:grid;gap:.3rem;min-width:0;font-size:.9rem'])
  assert.match(cssFor(root, '.dtd-panel .dtd-preset .dtd-model-trigger')[0], /font-size:inherit;.*padding:\.4rem/)
  assert.match(cssFor(root, '.dtd-preset .dtd-model-popup')[0], /inset-inline-start:0;inset-inline-end:auto;width:100%;z-index:20/)
  assert.deepEqual(cssFor(root, '.dtd-fallback-row .dtd-model-search'), ['position:static'])
})

test('without saved presets the config page starts from the built-in presets', async () => {
  const { builtinAgents } = await import('../src/agents.mjs')
  const names = ['架构', '修复', '实现者', '前端', '文书', '验收员', '探索', '审计', '审查']
  for (const [i, [id, preset]] of Object.entries(builtinAgents).entries()) {
    const root = editorFor({}, { providers: [], failures: [] }, i)
    const section = find(root, (n) => n.props['aria-label'] === 'Agent 模板列表')
    assert.deepEqual(findAll(section, (n) => n.props['data-dag-preset'] !== undefined).map((n) => n.props['data-dag-preset']),
      Object.keys(builtinAgents))
    const value = (label) => find(section, (n) => n.props['aria-label'] === label).props.value
    assert.deepEqual([value('Agent ID'), value('显示名'), value('角色说明')], [id, names[i], preset.instructions])
    // The page shows the name once and turns 「（建议…模型）」 into its own hint.
    const [, tier, intro] = /（建议(.+)模型）：(.+)$/.exec(preset.description)
    const detail = find(section, (n) => n.props['data-dag-preset-detail'] === id)
    assert.equal(text(find(detail, (n) => n.type === 'p')), intro)
    assert.equal(text(find(detail, (n) => n.props.className === 'dtd-tier')), '建议' + tier + '模型')
    assert.equal(value('简介'), preset.description, 'the saved description is unchanged')
    assert.equal(find(section, (n) => n.type === 'button' && text(n) === '补入内置模板'), undefined, 'nothing to restore')
  }
})

test('each conversation gets a right-sidebar tab that reads only its own runs', () => {
  const host = loadHost([])
  assert.deepEqual(
    host.injected.map((names) => [...names]),
    [['configForms'], ['sessions'], ['sidebarRight', 'sidebarRightTabs'], ['uiConversation']],
  )
  assert.deepEqual(
    host.tabs.map((t) => [t.id, t.kind, t.title()]),
    [['dsh-agent-teams/progress', 'agent-teams', '工单进度']],
  )
  assert.equal(host.slots['sidebar.right.pane.tab'].meta.key, 'dsh-agent-teams/progress')
  host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-1' })
  assert.deepEqual(host.urls, ['api/agent-teams.dashboard?parent=session-1'])

  // Each run opens as its own tab: the address names the run, the title its runId.
  const [tab] = host.tabs
  const key = 'a'.repeat(64)
  const address = 'dsh-resource://agent-teams/' + key + '/demo-agents-02'
  assert.deepEqual([...tab.patterns], ['dsh-resource://agent-teams/**'])
  assert.equal(tab.canOpen(address), true)
  assert.equal(tab.canOpen('dsh-resource://agent-teams/oops'), false)
  assert.equal(tab.title(address), '工单 · demo-agents-02')
  const pinned = loadHost([])
  pinned.renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-1',
    useTabInfo: () => ({ tab: { contentId: address } }),
  })
  assert.deepEqual(pinned.urls, ['api/agent-teams.dashboard?key=' + key + '&parent=session-1'])

  const two = [
    { key, runId: 'demo-agents-02', mode: 'active', total: 0, counts: {}, tickets: [] },
    { key: 'b'.repeat(64), runId: 'demo-agents-01', mode: 'active', total: 0, counts: {}, tickets: [] },
  ]
  const shown = loadHost([{ runs: two, selected: two[0] }, key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-1',
    useTabInfo: () => ({ tab: { contentId: address } }),
  })
  assert.equal(find(shown, (n) => n.props['aria-label'] === '选择运行'), undefined, 'a tab shows one run, no picker')

  const empty = loadHost([{ runs: [], selected: null }, ''])
  const pane = empty.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-1' })
  assert.match(text(pane), /这个对话还没有启动工单运行/)
})

test('the sidebar board scrolls, shows the dependency map before the ticket list, and opens worker conversations', async () => {
  const selected = {
    key: 'k'.repeat(64),
    runId: 'demo',
    parentId: 'session-captain',
    mode: 'active',
    total: 2,
    counts: { RUNNING: 1, PENDING: 1 },
    tickets: [
      { id: 'A', title: 'A', status: 'RUNNING', dependsOn: [], attempt: 1, childId: 'child-a', livePhase: { stage: 'agent' } },
      { id: 'B', title: 'B', status: 'PENDING', dependsOn: ['A'], attempt: 0 },
    ],
  }
  const host = loadHost([{ runs: [selected], selected }, selected.key, '', null, null, 'all', true])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  assert.equal(pane.props.style.overflowY, 'auto')
  assert.equal(pane.props.style.height, '100%')
  const order = findAll(pane, (n) => n.props['data-dag-map'] !== undefined || n.props['data-dag-ticket'] !== undefined)
  assert.ok(order[0].props['data-dag-map'] !== undefined, 'map comes first in the sidebar')

  const rowA = find(pane, (n) => n.props['data-dag-ticket'] === 'A')
  assert.equal(find(find(pane, (n) => n.props['data-dag-ticket'] === 'B'), (n) => text(n) === '查看对话'), undefined)
  await find(rowA, (n) => n.type === 'button' && text(n) === '查看对话').props.onClick()
  const detail = find(pane, (n) => n.props['data-dag-detail'] === 'A')
  assert.ok(find(detail, (n) => n.type === 'button' && text(n) === '查看对话'))
  assert.deepEqual(host.sessions, [
    ['refresh', 'session-captain'],
    ['open', { parentSessionId: 'session-captain', childSessionId: 'child-a', mode: 'continuable' }],
  ])
})

test('a dispatched map node opens its conversation from the card, without selecting the node', async () => {
  const selected = {
    key: 'k'.repeat(64),
    runId: 'demo',
    parentId: 'session-captain',
    mode: 'active',
    total: 2,
    counts: { RUNNING: 1, PENDING: 1 },
    tickets: [
      { id: 'A', title: 'A', status: 'RUNNING', dependsOn: [], attempt: 1, childId: 'child-a', livePhase: { stage: 'agent' } },
      { id: 'B', title: 'B', status: 'PENDING', dependsOn: ['A'], attempt: 0 },
    ],
  }
  const seeds = [{ runs: [selected], selected }, selected.key]
  const host = loadHost(seeds)
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const chats = findAll(pane, (n) => n.props['data-dag-node-chat'] !== undefined)
  assert.deepEqual(chats.map((n) => n.props['data-dag-node-chat']), ['A'], 'a ticket without a child session has no entry')
  const chat = chats[0]
  assert.equal(chat.type, 'button')
  assert.equal(text(chat), '查看对话')
  assert.equal(chat.props['aria-label'], '查看 A 的对话')
  // A button cannot nest inside the node's button, so it overlays the card as a sibling.
  const nodeA = find(pane, (n) => n.props['data-dag-node'] === 'A')
  assert.equal(find(nodeA, (n) => n.props['data-dag-node-chat'] !== undefined), undefined)
  // The card keeps a row free for it, so it never covers the title.
  assert.ok(nodeA.props.style.height >= 76 + 20)
  assert.ok(cssFor(pane, '.dtd-panel .dtd-node-chat').length)

  // Leaving the card for its overlay keeps that ticket's chain lit.
  chat.props.onMouseEnter()
  assert.ok(host.indexed.some(([, value]) => value === 'A'), 'hovering the entry keeps its ticket hovered')
  const before = host.indexed.length
  await chat.props.onClick()
  assert.deepEqual(host.indexed.slice(before), [], 'opening the conversation does not select the node')
  assert.deepEqual(host.sessions.at(-1), [
    'open',
    { parentSessionId: 'session-captain', childSessionId: 'child-a', mode: 'continuable' },
  ])
})

test('map cards keep their size when no conversation can be opened', () => {
  const root = boardFor([{ id: 'A', title: 'A', status: 'RUNNING', childId: 'child-a' }])
  assert.equal(find(root, (n) => n.props['data-dag-node-chat'] !== undefined), undefined)
  assert.equal(find(root, (n) => n.props['data-dag-node'] === 'A').props.style.height, 76)
})

// The A/C/T/B/D plan of the review design: three named members own five tasks.
function reviewRun() {
  const presets = [
    { id: 'implementer', name: '实现者', description: '', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'test-writer', name: '测试员', description: '', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { id: 'docs', name: '文档员', description: '', provider: '', model: '', reasoningEffort: '' },
  ]
  const route = (agent) => {
    const p = presets.find((x) => x.id === agent)
    return { provider: p.provider, model: p.model, reasoningEffort: p.reasoningEffort }
  }
  return {
    key: 'k'.repeat(64),
    runId: 'plan',
    parentId: 'session-captain',
    mode: 'staged',
    attached: true,
    revision: 'r'.repeat(64),
    total: 5,
    counts: { PENDING: 5 },
    captain: { provider: 'magpie', model: 'auto/claude-opus-5-5' },
    presets,
    tickets: [
      ['A', '定义接口', [], 'implementer'],
      ['C', '实现服务', ['A'], 'implementer'],
      ['T', '编写测试', ['C'], 'test-writer'],
      ['B', '接入客户端', ['A'], 'implementer'],
      ['D', '更新文档', ['B'], 'docs'],
    ].map(([id, title, dependsOn, agent]) => ({
      id,
      title,
      status: 'PENDING',
      dependsOn,
      attempt: 0,
      agent,
      route: route(agent),
    })),
  }
}

test('plan review lists each check command, marks the ones the captain wrote and names unchecked tasks', () => {
  const selected = {
    ...reviewRun(),
    checks: { 'py-test': [['uv', 'run', 'pytest', '-q']], lint: [['ruff', 'check', '.']] },
    planChecks: ['py-test'],
  }
  selected.tickets = selected.tickets.map((t) => ({
    ...t,
    verify: { A: ['py-test', 'lint'], C: ['py-test'], T: ['py-test'] }[t.id] ?? [],
  }))
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const block = find(pane, (n) => n.props['aria-label'] === '验收命令')
  assert.ok(block, 'the review has a check block')
  const rows = findAll(block, (n) => n.props['data-dag-check'] !== undefined)
  assert.deepEqual(rows.map((r) => r.props['data-dag-check']), ['py-test', 'lint'])
  assert.match(text(rows[0]), /队长编写，需你确认.*A、C、T.*uv run pytest -q/)
  assert.match(text(rows[1]), /插件配置.*A.*ruff check \./)
  assert.match(text(find(block, (n) => n.props['data-dag-unchecked'] !== undefined)), /B、D 没有本票专属验收命令/)
  assert.match(text(find(block, (n) => n.props['data-dag-unchecked'] !== undefined)), /累计回归检查/)
})

test('plan review warns about tickets that may run together on overlapping files, and shows nothing without overlaps', () => {
  const plain = reviewRun()
  const quiet = loadHost([{ runs: [plain], selected: plain }, plain.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  assert.equal(find(quiet, (n) => n.props['data-dag-overlaps'] !== undefined), undefined)

  const selected = {
    ...reviewRun(),
    fileOverlaps: [
      { tickets: ['B', 'C'], files: ['src/main.js', 'src/** ↔ src/events.js'] },
      { tickets: ['B', 'D'], files: ['src/main.js'] },
    ],
  }
  const pane = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  const block = find(pane, (n) => n.props['data-dag-overlaps'] !== undefined)
  assert.ok(block, 'the review has an overlap block')
  assert.match(text(block), /文件重叠提醒/)
  assert.match(text(block), /不会阻止启动/)
  const rows = findAll(block, (n) => n.props['data-dag-overlap'] !== undefined).map(text)
  assert.deepEqual(rows, ['B 与 C：src/main.js、src/** ↔ src/events.js', 'B 与 D：src/main.js'])
})

test('plan review names a check no task uses yet and keeps every argument boundary and control character visible', () => {
  const selected = {
    ...reviewRun(),
    checks: {
      used: [['node', '--test']],
      later: [
        ['node', '', 'a b', 'a\nb', 'a\\nb', '""', 'bell\x07', 'nbsp\u00a0', 'bidi\u202e', 'tag\u{e0001}', '路径/x.js'],
        ['npm', 'test'],
      ],
    },
    planChecks: ['used', 'later'],
  }
  selected.tickets = selected.tickets.map((t) => ({ ...t, verify: t.id === 'A' ? ['used'] : [] }))
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const row = (id) => find(pane, (n) => n.props['data-dag-check'] === id)
  assert.match(text(row('used')), /队长编写，需你确认.*工单：A/)
  const later = row('later')
  assert.match(text(later), /队长编写，需你确认/)
  assert.equal(text(find(later, (n) => n.props['data-dag-check-users'] !== undefined)), '尚无工单引用，批准后可供追加工单使用')
  assert.deepEqual(
    findAll(later, (n) => n.props.className === 'dtd-check-cmd').map(text),
    [
      'node "" "a b" "a\\nb" "a\\\\nb" "\\"\\"" "bell\\u0007" "nbsp\\u00a0" "bidi\\u202e" "tag\\u{e0001}" 路径/x.js',
      'npm test',
    ],
  )
})

test('plan review: named members with their tasks and model, compact task list, map and fixed actions', () => {
  const selected = reviewRun()
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  assert.match(text(review), /执行前计划审查/)
  assert.match(text(review), /待确认/)
  assert.match(text(review), /3 名成员 · 5 项任务 · 4 条依赖/)
  for (const step of ['审查计划', '确认模型', '开始执行']) assert.doesNotMatch(text(review), new RegExp(step))
  // The captain is the first row of the member list, without a checkbox or model picker.
  const block = find(review, (n) => n.props['aria-label'] === 'Agent 模板与执行实例')
  assert.equal(findAll(review, (n) => n.props['data-dag-captain'] !== undefined).length, 1)
  const captainRow = find(block, (n) => n.props['data-dag-captain'] !== undefined)
  assert.ok(captainRow, 'the captain row sits in the member list')
  assert.match(text(captainRow), /队长.*claude-opus-5-5/)
  assert.doesNotMatch(text(captainRow), /当前对话/)
  assert.equal(find(captainRow, (n) => n.type === 'input' || n.type === 'select'), undefined, 'the captain model is fixed')

  const members = findAll(review, (n) => n.props['data-dag-member'] !== undefined)
  assert.deepEqual(members.map((m) => m.props['data-dag-member']), ['implementer', 'test-writer', 'docs'])
  assert.match(text(members[0]), /实现者/)
  // Owned tasks have their own column, outside the name cell; groups start expanded.
  const ownedCell = find(members[0], (n) => n.props['data-dag-member-tasks'] !== undefined)
  assert.equal(text(ownedCell), '▾ 3 张')
  assert.equal(ownedCell.props.title, 'A、C、B', 'collapsed rows retain the actual ticket IDs')
  assert.equal(ownedCell.props['aria-expanded'], true)
  assert.doesNotMatch(text(find(members[0], (n) => n.props.className === 'dtd-member-name')), /负责/)
  assert.match(text(find(block, (n) => n.props.className === 'dtd-member-head')), /Agent 模板.*Worker 实例（工单）.*模型.*思考强度/)
  assert.doesNotMatch(text(members[0]), /implementer/, 'members show their name, not the preset ID')
  const field = (label) => find(review, (n) => n.props['aria-label'] === label)
  assert.equal(field('实现者 的模型').props['data-dag-model-value'], JSON.stringify(['acme', 'deep-2']))
  assert.equal(field('实现者 的思考强度').props.value, 'high')
  assert.equal(field('文档员 的模型').props['data-dag-model-value'], '')
  assert.equal(field('批量修改模型'), undefined, 'the bulk picker appears only once members are checked')
  assert.equal(find(review, (n) => n.props['aria-label'] === '任务与依赖'), undefined, 'no separate redundant task list')

  // Ticket sub-rows live inside the unified member table, grouped by member.
  const tasks = findAll(block, (n) => n.props['data-dag-task'] !== undefined)
  assert.deepEqual(tasks.map((t) => t.props['data-dag-task']), ['A', 'C', 'B', 'T', 'D'])
  assert.match(text(tasks[0]), /A定义接口/)
  assert.match(text(tasks[2]), /等 A/, 'dependencies appear inline in the unified table')
  assert.equal(field('A 的负责人').props.value, 'implementer', 'owner reassign select sits inline in the ticket row')
  assert.doesNotMatch(text(tasks[0]), /继承模板/, 'inherited rows avoid noisy default labels')

  const node = find(review, (n) => n.props['data-dag-node'] === 'A')
  assert.equal(text(node), 'A实现者定义接口', 'a map node shows its ID, owner and task')
  assert.equal(node.props['data-tone'], 'neutral', 'a task that can start is plain')
  assert.equal(
    find(review, (n) => n.props['data-dag-node'] === 'T').props['data-tone'],
    'neutral',
    'nothing has started, so a waiting task is plain grey too',
  )
  assert.match(text(find(review, (n) => n.props['data-dag-node'] === 'T')), /T测试员编写测试/)
  assert.equal(find(review, (n) => n.props['data-dag-detail'] !== undefined), undefined)
  assert.equal(find(pane, (n) => n.props['data-dag-ticket'] !== undefined), undefined, 'no progress list yet')

  const bar = find(review, (n) => n.props['data-dag-actions'] !== undefined)
  assert.deepEqual(
    findAll(bar, (n) => n.type === 'button').map(text),
    ['确认并启动', '返回对话修改', '放弃本次计划'],
  )
  find(bar, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  const impl = { agent: 'implementer', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' }
  assert.deepEqual(host.posts, [
    [
      'api/agent-teams.approve',
      {
        key: selected.key,
        action: 'approve',
        revision: selected.revision,
        choices: [
          { id: 'A', ...impl },
          { id: 'C', ...impl },
          { id: 'T', agent: 'test-writer', provider: 'acme', model: 'fast-1', reasoningEffort: '' },
          { id: 'B', ...impl },
          { id: 'D', agent: 'docs', provider: '', model: '', reasoningEffort: '' },
        ],
      },
    ],
  ])
  assert.deepEqual(
    { ...host.postHeaders[0] },
    { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
    'the approval request carries the JSON type and the plugin header the host requires',
  )
})

function stagedRun(tickets) {
  return {
    key: 'k'.repeat(64),
    runId: 'plan',
    parentId: 'session-captain',
    mode: 'staged',
    attached: true,
    revision: 'r'.repeat(64),
    total: tickets.length,
    counts: { PENDING: tickets.length },
    captain: { provider: 'magpie', model: 'auto/claude-opus-5-5' },
    presets: [],
    tickets: tickets.map(([id, provider, model]) => ({
      id,
      title: id,
      status: 'PENDING',
      dependsOn: [],
      attempt: 0,
      agent: null,
      route: { provider, model, reasoningEffort: '' },
    })),
  }
}

test('plan review has no run concurrency control even when the run reports maxWorkers', () => {
  const selected = { ...reviewRun(), maxWorkers: 4 }
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  assert.doesNotMatch(text(review), /最多同时|同时运行工单数|成员是角色模板/)
  assert.equal(find(review, (n) => n.props['aria-label'] === '同时运行工单数'), undefined)
  assert.equal(find(review, (n) => n.props['aria-label'] === '并行'), undefined)
  assert.equal(find(review, (n) => n.type === 'input' && n.props.type === 'number'), undefined)
  assert.match(text(review), /3 名成员 · 5 项任务 · \d+ 条依赖/)
  find(review, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  assert.equal(host.posts.length, 1)
  assert.equal(Object.hasOwn(host.posts[0][1], 'maxWorkers'), false, 'approval never overrides concurrency')
  assert.equal(host.posts[0][1].revision, selected.revision)
})

test('plan review turns a stale-revision 409 into a refreshed plan and asks for a fresh confirmation', async () => {
  const selected = reviewRun()
  const view = { runs: [{ ...selected }], selected }
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: async () => ({ ok: true, status: 200, json: async () => view }),
    postRespond: async () => ({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({ code: 'stale-revision', message: 'The plan changed after you reviewed it' }),
    }),
  })
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await flush()
  const readsBefore = host.urls.length
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  find(review, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await flush()
  await flush()
  const notice = host.sets.find((v) => typeof v === 'string' && /计划已更新/.test(v))
  assert.ok(notice, 'the user is told the plan changed')
  assert.match(notice, /再次确认/)
  assert.ok(host.urls.length > readsBefore, 'the review re-reads the plan after the 409')
  assert.equal(host.posts[0][1].revision, selected.revision, 'the approval echoed the revision it showed')
})

test('plan review keeps the edits that still apply when a ticket is appended', () => {
  // The user has already changed a ticket owner before an appended ticket
  // arrives; after the refresh the plan shows the new ticket and the earlier
  // edit still applies.
  const selected = { ...reviewRun(), maxWorkers: 4 }
  selected.tickets = [
    ...selected.tickets,
    { id: 'E', title: '补丁', status: 'PENDING', dependsOn: [], attempt: 0, agent: 'docs', route: { provider: '', model: '', reasoningEffort: '' } },
  ]
  selected.total = 6
  selected.counts = { PENDING: 6 }
  const seeds = [
    { runs: [selected], selected },
    selected.key,
    // Dashboard: error, lastRead
    '',
    null,
    // PlanReview: owners, routes, catalog, busy, error, confirmDiscard,
    // checked, expanded, bulk, hovered
    { D: 'implementer' },
    null,
    null,
    false,
    '',
    false,
    new Set(),
    null,
    null,
    null,
  ]
  const host = loadHost(seeds, { respond: async () => ({ ok: true, status: 200, json: async () => ({ runs: [selected], selected }) }) })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  const tasks = findAll(review, (n) => n.props['data-dag-task'] !== undefined)
  assert.deepEqual(tasks.map((t) => t.props['data-dag-task']), ['A', 'C', 'B', 'D', 'T', 'E'])
  // The appended ticket keeps its planned owner rather than becoming undefined.
  assert.equal(find(review, (n) => n.props['aria-label'] === 'E 的负责人').props.value, 'docs')
  // The edit the user made (D -> implementer) survived the refresh and moved D under implementer.
  assert.equal(find(review, (n) => n.props['aria-label'] === 'D 的负责人').props.value, 'implementer')
})

// A plan review opened at `pinned` but now showing a polled plan with an extra
// ticket. Seeds are the hook order: Dashboard (data, selectedKey, error,
// lastRead) then PlanReview (owners, routes, catalog, busy, error,
// confirmDiscard, checked, expanded, bulk, hovered, pinnedRevision,
// pinnedIds).
function changedPlanSeeds(selected, { owners = null, pinned, pinnedIds }) {
  const view = { runs: [selected], selected }
  return [
    view,
    selected.key,
    '',
    null,
    owners,
    null,
    catalog,
    false,
    '',
    false,
    new Set(),
    null,
    null,
    null,
    pinned,
    pinnedIds,
  ]
}

test('plan review pins the version it opened and asks to reconfirm when a poll changes it', () => {
  const selected = reviewRun()
  selected.revision = 'n'.repeat(64)
  selected.tickets = [
    ...selected.tickets,
    {
      id: 'E',
      title: '补丁',
      status: 'PENDING',
      dependsOn: [],
      attempt: 0,
      agent: 'docs',
      route: { provider: '', model: '', reasoningEffort: '' },
    },
  ]
  selected.total = 6
  selected.counts = { PENDING: 6 }
  // The review was opened at an older revision holding only A, C, T, B, D.
  const seeds = changedPlanSeeds(selected, {
    owners: { D: 'implementer' },
    pinned: 'o'.repeat(64),
    pinnedIds: ['A', 'C', 'T', 'B', 'D'],
  })
  const host = loadHost(seeds)
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)

  const notice = find(review, (n) => n.props['data-dag-plan-changed'] !== undefined)
  assert.ok(notice, 'a plan that changed under review is called out')
  assert.match(text(notice), /计划已更新/)
  assert.match(text(notice), /新增工单 E/, 'the notice names the appended ticket')

  // The appended ticket is shown with its planned owner, and the edit the user
  // made before the poll still applies to the ticket it named.
  const tasks = findAll(review, (n) => n.props['data-dag-task'] !== undefined)
  assert.deepEqual(tasks.map((t) => t.props['data-dag-task']), ['A', 'C', 'B', 'D', 'T', 'E'])
  assert.equal(find(review, (n) => n.props['aria-label'] === 'E 的负责人').props.value, 'docs')
  assert.equal(find(review, (n) => n.props['aria-label'] === 'D 的负责人').props.value, 'implementer')

  // Approval is refused until the user explicitly reconfirms the new plan.
  const approve = find(review, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.equal(approve.props.disabled, true, 'a changed plan cannot be approved until reconfirmed')

  host.sets.length = 0
  find(notice, (n) => n.type === 'button' && text(n) === '确认最新计划').props.onClick()
  assert.ok(host.sets.includes(selected.revision), 'reconfirm pins the polled revision')
  assert.deepEqual(
    host.sets.find((v) => Array.isArray(v)),
    ['A', 'C', 'T', 'B', 'D', 'E'],
    'reconfirm pins the polled ticket list',
  )
})

test('after reconfirming, approval sends the newly pinned revision and is enabled again', () => {
  const selected = reviewRun()
  selected.revision = 'n'.repeat(64)
  // The user has reconfirmed, so the pinned revision now matches the polled one.
  const seeds = changedPlanSeeds(selected, {
    pinned: selected.revision,
    pinnedIds: selected.tickets.map((t) => t.id),
  })
  const host = loadHost(seeds)
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  assert.equal(
    find(review, (n) => n.props['data-dag-plan-changed'] !== undefined),
    undefined,
    'no pending-change notice once reconfirmed',
  )
  const approve = find(review, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.equal(approve.props.disabled, false)
  approve.props.onClick()
  assert.equal(host.posts[0][1].revision, selected.revision, 'approval echoes the pinned revision')
})

test('plan review shows the server message for a non-stale approval refusal', async () => {
  const selected = reviewRun()
  const view = { runs: [selected], selected }
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: async () => ({ ok: true, status: 200, json: async () => view }),
    postRespond: async () => ({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ code: 'duplicate-ticket', message: 'Duplicate ticket ID in approval: A' }),
    }),
  })
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await flush()
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  find(review, (n) => n.type === 'button' && text(n) === '确认并启动').props.onClick()
  await flush()
  await flush()
  const messages = host.sets.filter((v) => typeof v === 'string')
  assert.ok(
    messages.some((v) => /Duplicate ticket ID in approval: A/.test(v)),
    'the server message is shown for a duplicate ticket id',
  )
  assert.equal(
    messages.some((v) => /计划已更新/.test(v)),
    false,
    'only a stale revision shows the plan-updated message',
  )
})


// PlanReview hook 4 after Dashboard's four (data, selectedKey, error, lastRead)
// is busy: owners, routes, catalog, busy.
const REVIEW_BUSY = 7
const reviewSeeds = (selected, busy = false) => [
  { runs: [selected], selected },
  selected.key,
  '',
  null,
  null,
  null,
  catalog,
  busy,
  '',
  false,
  new Set(),
  null,
  null,
  null,
  selected.revision,
  selected.tickets.map((t) => t.id),
]
const flush = () => new Promise((resolve) => setImmediate(resolve))
const settleAll = async () => {
  for (let i = 0; i < 12; i++) await flush()
}
const busySets = (host) => host.indexed.filter(([at]) => at === REVIEW_BUSY).map(([, v]) => v)

test('plan review keeps approve locked until the refresh after a successful approval finishes', async () => {
  const selected = reviewRun()
  let releasePost
  let releaseGet
  let gets = 0
  const view = { runs: [selected], selected }
  const host = loadHost(reviewSeeds(selected), {
    respond: () =>
      new Promise((resolve) => {
        gets++
        if (gets === 1) resolve({ ok: true, status: 200, json: async () => view })
        else releaseGet = resolve
      }),
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  const approve = find(review, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.equal(approve.props.disabled, false)
  approve.props.onClick()
  approve.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 1, 'a second click before the POST returns is ignored')
  assert.equal(busySets(host).at(-1), true)

  const locked = loadHost(reviewSeeds(selected, true)).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  assert.equal(
    find(find(locked, (n) => n.props['data-dag-review'] !== undefined), (n) => n.type === 'button' && text(n) === '确认并启动')
      .props.disabled,
    true,
    'the button stays disabled while the approval is in flight',
  )

  const busyBeforeRefresh = busySets(host).length
  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.ok(gets >= 2, 'a successful approval re-reads the plan')
  assert.equal(busySets(host).at(-1), true, 'the button stays locked until the refresh settles')
  assert.equal(busySets(host).filter((v, i, all) => i >= busyBeforeRefresh && v === false).length, 0)

  releaseGet({ ok: true, status: 200, json: async () => view })
  await settleAll()
  assert.equal(busySets(host).at(-1), false, 'a finished refresh unlocks even if the plan is still staged')
})

test('plan review unlocks the approve button when the approval is refused', async () => {
  const selected = reviewRun()
  const view = { runs: [selected], selected }
  const host = loadHost(reviewSeeds(selected), {
    respond: async () => ({ ok: true, status: 200, json: async () => view }),
    postRespond: async () => ({ ok: false, status: 400, text: async () => '选择无效' }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const approve = find(pane, (n) => n.type === 'button' && text(n) === '确认并启动')
  approve.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.equal(busySets(host).at(-1), false, 'a refused approval unlocks immediately')
  assert.ok(host.sets.some((v) => typeof v === 'string' && /选择无效/.test(v)))
  approve.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after a failure')
})

test('final review keeps Accept locked until the refresh after a successful decision finishes', async () => {
  const selected = {
    ...reviewRun(),
    mode: 'active',
    attached: true,
    runReview: { key: 'c'.repeat(64), state: 'pending', commit: 'a'.repeat(40), specHash: 'b'.repeat(64) },
  }
  const view = { runs: [selected], selected }
  let releasePost
  let releaseGet
  let gets = 0
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: () =>
      new Promise((resolve) => {
        gets++
        if (gets === 1) resolve({ ok: true, status: 200, json: async () => view })
        else releaseGet = resolve
      }),
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const gate = find(pane, (n) => n.props['data-dag-final-review'] !== undefined)
  const accept = find(gate, (n) => n.type === 'button' && text(n) === 'Accept this commit')
  assert.equal(accept.props.disabled, false)
  accept.props.onClick()
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 1, 'a second click before the POST returns is ignored')
  assert.equal(host.posts[0][1].action, 'review_approve')

  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.ok(gets >= 2, 'a successful decision re-reads the run')
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 1, 'a click during the refresh is ignored')

  releaseGet({ ok: true, status: 200, json: async () => view })
  await settleAll()
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after the refresh finishes')
})

test('final review unlocks Accept when the decision is refused', async () => {
  const selected = {
    ...reviewRun(),
    mode: 'active',
    attached: true,
    runReview: { key: 'c'.repeat(64), state: 'pending', commit: 'a'.repeat(40), specHash: 'b'.repeat(64) },
  }
  const view = { runs: [selected], selected }
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: async () => ({ ok: true, status: 200, json: async () => view }),
    postRespond: async () => ({ ok: false, status: 409, text: async () => 'already decided' }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const accept = find(pane, (n) => n.type === 'button' && text(n) === 'Accept this commit')
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 1)
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after a failure')
  assert.ok(host.sets.some((v) => typeof v === 'string' && /already decided/.test(v)))
})


test('plan review unlocks approve when the forced refresh never resolves and times out', async () => {
  const selected = reviewRun()
  let releasePost
  let gets = 0
  const view = { runs: [selected], selected }
  const host = loadHost(reviewSeeds(selected), {
    respond: (url) => {
      if (String(url).includes('api/agent-teams.models')) {
        return { ok: true, status: 200, json: async () => catalog }
      }
      gets++
      if (gets === 1) return { ok: true, status: 200, json: async () => view }
      return new Promise(() => {})
    },
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  const approve = find(review, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.equal(approve.props.disabled, false)
  approve.props.onClick()
  await settleAll()
  const busyBeforeRefresh = busySets(host).length
  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.ok(gets >= 2, 'a successful approval starts a forced refresh')
  assert.equal(busySets(host).at(-1), true, 'the button stays locked while the refresh hangs')
  const limit = host.pending().filter((t) => t.ms === 12000)
  assert.ok(limit.length >= 1, 'a hung forced refresh has a 12-second limit')
  for (const timer of limit) host.fire(timer)
  await settleAll()
  assert.equal(busySets(host).at(-1), false, 'the timeout unlocks the button')
  assert.equal(busySets(host).filter((v, i) => i >= busyBeforeRefresh && v === false).length > 0, true)
  assert.ok(
    host.sets.some((v) => typeof v === 'string' && /超时/.test(v)),
    'the user is told the refresh timed out',
  )
  approve.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after the timeout')
})

test('plan review unlocks approve when the forced refresh is rejected', async () => {
  const selected = reviewRun()
  let releasePost
  let gets = 0
  const view = { runs: [selected], selected }
  const host = loadHost(reviewSeeds(selected), {
    respond: (url) => {
      if (String(url).includes('api/agent-teams.models')) {
        return { ok: true, status: 200, json: async () => catalog }
      }
      gets++
      if (gets === 1) return { ok: true, status: 200, json: async () => view }
      return Promise.reject(new Error('network down'))
    },
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  const approve = find(review, (n) => n.type === 'button' && text(n) === '确认并启动')
  approve.props.onClick()
  await settleAll()
  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.ok(gets >= 2, 'a successful approval starts a forced refresh')
  assert.equal(busySets(host).at(-1), false, 'a rejected refresh unlocks the button')
  assert.ok(
    host.sets.some((v) => typeof v === 'string' && /network down|暂不可用|刷新/.test(v)),
    'the user is told the refresh failed',
  )
  approve.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after a rejected refresh')
})

test('final review unlocks Accept when the forced refresh never resolves and times out', async () => {
  const selected = {
    ...reviewRun(),
    mode: 'active',
    attached: true,
    runReview: { key: 'c'.repeat(64), state: 'pending', commit: 'a'.repeat(40), specHash: 'b'.repeat(64) },
  }
  const view = { runs: [selected], selected }
  let releasePost
  let gets = 0
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: (url) => {
      if (String(url).includes('api/agent-teams.models')) {
        return { ok: true, status: 200, json: async () => catalog }
      }
      gets++
      if (gets === 1) return { ok: true, status: 200, json: async () => view }
      return new Promise(() => {})
    },
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const gate = find(pane, (n) => n.props['data-dag-final-review'] !== undefined)
  const accept = find(gate, (n) => n.type === 'button' && text(n) === 'Accept this commit')
  accept.props.onClick()
  await settleAll()
  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  assert.equal(host.posts.length, 1)
  assert.ok(gets >= 2, 'a successful decision starts a forced refresh')
  const limit = host.pending().filter((t) => t.ms === 12000)
  assert.ok(limit.length >= 1, 'a hung forced refresh has a 12-second limit')
  for (const timer of limit) host.fire(timer)
  await settleAll()
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after the timeout')
})

test('final review unlocks Accept when the forced refresh is rejected', async () => {
  const selected = {
    ...reviewRun(),
    mode: 'active',
    attached: true,
    runReview: { key: 'c'.repeat(64), state: 'pending', commit: 'a'.repeat(40), specHash: 'b'.repeat(64) },
  }
  const view = { runs: [selected], selected }
  let releasePost
  let gets = 0
  const host = loadHost([{ runs: [selected], selected }, selected.key], {
    respond: (url) => {
      if (String(url).includes('api/agent-teams.models')) {
        return { ok: true, status: 200, json: async () => catalog }
      }
      gets++
      if (gets === 1) return { ok: true, status: 200, json: async () => view }
      return Promise.reject(new Error('network down'))
    },
    postRespond: () => new Promise((resolve) => { releasePost = resolve }),
  })
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  await settleAll()
  const accept = find(pane, (n) => n.type === 'button' && text(n) === 'Accept this commit')
  accept.props.onClick()
  await settleAll()
  releasePost({ ok: true, status: 200, text: async () => '', json: async () => ({}) })
  await settleAll()
  accept.props.onClick()
  await settleAll()
  assert.equal(host.posts.length, 2, 'the button can be used again after a rejected refresh')
})

test('built-in presets saved without a display name still show their Chinese name', () => {
  const selected = reviewRun()
  selected.presets = selected.presets.map((p) => ({ ...p, name: '' }))
  const pane = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  const names = findAll(pane, (n) => n.props['data-dag-member'] !== undefined).map((m) => text(m))
  assert.match(names[0], /实现者/)
  // test-writer and docs are no longer built in, so with no saved name they show their ID.
  assert.match(names[1], /^test-writer/)
  assert.match(names[2], /^docs/)
})

test('the captain avatar follows its vendor; each member has its own colour, also on its map nodes', () => {
  const selected = reviewRun()
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const avatar = (node) => find(node, (n) => n.props['data-dag-avatar'] !== undefined).props
  assert.equal(avatar(find(pane, (n) => n.props['data-dag-captain'] !== undefined))['data-dag-avatar'], 'claude')
  const colour = (match) => avatar(find(pane, match))['data-dag-color']
  const members = ['implementer', 'test-writer', 'docs'].map((id) => colour((n) => n.props['data-dag-member'] === id))
  assert.equal(new Set(members).size, 3)
  const owner = (id) =>
    find(find(pane, (n) => n.props['data-dag-node'] === id), (n) => n.props['data-dag-color'] !== undefined).props[
      'data-dag-color'
    ]
  assert.equal(owner('C'), members[0], 'a map node names its owner in the member colour')
  assert.equal(owner('D'), members[2])
})

test('vendor recognition covers the main model families and falls back to a generic figure', () => {
  const vendorFor = (provider, model) => {
    const selected = { ...reviewRun(), captain: { provider, model } }
    const pane = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
      sessionId: 'session-captain',
    })
    const captain = find(pane, (n) => n.props['data-dag-captain'] !== undefined)
    return find(captain, (n) => n.props['data-dag-avatar'] !== undefined).props['data-dag-avatar']
  }
  assert.deepEqual(
    [
      ['deepseek-official', 'deepseek-v4-pro'],
      ['xai', 'grok-4'],
      ['google', 'gemini-2.5-pro'],
      ['openai', 'gpt-5'],
      ['local', 'llama-3'],
      ['magpie-anthropic', 'agy-cli/gemini-4-hydrogen'],
      ['magpie-anthropic', 'devin/swe-2'],
    ].map(([p, m]) => vendorFor(p, m)),
    ['deepseek', 'grok', 'gemini', 'gpt', 'generic', 'gemini', 'claude'],
  )
})

test('a ticket on a gateway provider named after one vendor shows the vendor its model names', () => {
  const root = boardFor([
    {
      id: 'routed',
      status: 'RUNNING',
      model: 'magpie-anthropic/agy-cli/gemini-4-hydrogen',
      route: { provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-hydrogen', reasoningEffort: '' },
    },
    { id: 'legacy', status: 'PENDING', model: 'magpie-anthropic/agy-cli/gemini-4-carbon' },
  ], { listOpen: true })
  for (const id of ['routed', 'legacy']) {
    const avatar = find(
      find(root, (n) => n.props['data-dag-ticket'] === id),
      (n) => n.props['data-dag-avatar'] !== undefined,
    )
    assert.equal(avatar.props['data-dag-avatar'], 'gemini', id + ' is Gemini, not Claude')
  }
})

test('a recognised vendor avatar shows that vendor icon and no abbreviation tag; an unknown model keeps the ? figure', () => {
  const models = {
    deepseek: 'deepseek-official/deepseek-v4-pro',
    claude: 'anthropic/claude-opus-4',
    gemini: 'google/gemini-2.5-pro',
    grok: 'xai/grok-4',
    gpt: 'openai/gpt-5',
    qwen: 'dashscope/qwen3-max',
    kimi: 'moonshot/kimi-k2',
    glm: 'zhipu/glm-4.6',
  }
  const root = boardFor([
    ...Object.entries(models).map(([id, model]) => ({ id, status: 'PENDING', model })),
    { id: 'unknown', status: 'PENDING', model: 'local/llama-3' },
  ], { listOpen: true })
  const avatarOf = (id) =>
    find(
      find(root, (n) => n.props['data-dag-ticket'] === id),
      (n) => n.props['data-dag-avatar'] !== undefined,
    )
  const tags = (node) => findAll(node, (n) => n.props.className === 'dtd-avatar-tag')
  for (const id of Object.keys(models)) {
    const avatar = avatarOf(id)
    assert.equal(avatar.props['data-dag-avatar'], id)
    const icon = find(avatar, (n) => n.props['data-dag-vendor-icon'] !== undefined)
    assert.equal(icon?.props['data-dag-vendor-icon'], id, id + ' shows its own icon')
    assert.ok(findAll(icon, (n) => n.type === 'path' && n.props.d).length > 0, id + ' icon has path data')
    assert.deepEqual(tags(avatar), [], id + ' has no abbreviation tag')
    assert.equal(text(avatar), '')
  }
  const unknown = avatarOf('unknown')
  assert.equal(unknown.props['data-dag-avatar'], 'generic')
  assert.equal(unknown.props.title, '通用模型')
  assert.equal(find(unknown, (n) => n.props['data-dag-vendor-icon'] !== undefined), undefined)
  assert.deepEqual(tags(unknown).map(text), ['?'])
})

// Dashboard: data, selectedKey, error, lastRead. RunWorkspace: page, jump. RunProgress: filter, listOpen, mapOpen,
// hovered, selected. DependencyMap: the measured width of the map area (null before layout).
function mapFor(tickets, width = null) {
  const selected = {
    key: 'k'.repeat(64),
    runId: 'fit',
    mode: 'active',
    complete: false,
    total: tickets.length,
    counts: { PENDING: tickets.length },
    tickets: tickets.map((t) => ({ dependsOn: [], attempt: 0, status: 'PENDING', ...t })),
  }
  const Dashboard = loadBoard([{ runs: [selected], selected }, selected.key, '', null, null, 'all', true, true, null, null, width])
  return find(render({ type: Dashboard, props: {}, children: [] }), (n) => n.props['data-dag-map'] !== undefined)
}
const nodeBox = (map, id) => find(map, (n) => n.props['data-dag-node'] === id).props.style

test('map nodes widen to fill a wider panel, within limits, and keep the base size before measuring', () => {
  const plan = [
    { id: 'A', title: '实现问候函数' },
    { id: 'C', title: '实现输入清理' },
    { id: 'B', title: '组合上游函数', dependsOn: ['A', 'C'] },
  ]
  const base = nodeBox(mapFor(plan), 'A').width
  const wide = mapFor(plan, 900)
  const canvas = find(wide, (n) => n.props.className === 'dtd-canvas').props.style
  assert.ok(nodeBox(wide, 'A').width > base, 'two columns in 900px get wider cards')
  assert.ok(nodeBox(wide, 'A').width <= 320, 'cards stop growing at a readable width')
  assert.ok(canvas.width <= 900, 'the map fits the measured width')
  assert.equal(nodeBox(mapFor(plan, 300), 'A').width, base, 'a narrow panel keeps the base card and scrolls')
  assert.equal(nodeBox(wide, 'A').left, 0)
  assert.equal(nodeBox(wide, 'B').left, nodeBox(wide, 'A').width + (canvas.width - 2 * nodeBox(wide, 'A').width))
})

test('the board uses the full sidebar width and tighter spacing than settings pages', () => {
  const root = boardFor(sample)
  const rules = cssFor(root, '.dtd-panel.dtd-dashboard').join(';')
  assert.match(rules, /max-width:none/)
  assert.match(rules, /gap:\.8rem/)
})

test('map cards grow taller for long titles, and title text grows with wider cards', () => {
  const short = mapFor([{ id: 'A', title: '短标题' }])
  const long = mapFor([{ id: 'A', title: '把运行进度看板的依赖图改成按面板宽度自适应，并让长标题完整显示出来' }])
  assert.ok(nodeBox(long, 'A').height > nodeBox(short, 'A').height)
  const size = (map) => parseFloat(find(map, (n) => n.props['data-dag-node'] === 'A').props.style.fontSize)
  assert.ok(size(mapFor([{ id: 'A', title: '短标题' }], 900)) > size(short))
})

test('map nodes drop the coloured square: the status icon and a larger model icon remain', () => {
  const map = mapFor([
    { id: 'A', title: 'A1', status: 'INTEGRATED', model: 'magpie/group/deepseek' },
    { id: 'B', title: 'B1', dependsOn: ['A'] },
  ])
  const node = find(map, (n) => n.props['data-dag-node'] === 'A')
  assert.equal(find(node, (n) => n.props.className === 'dtd-dot'), undefined)
  assert.ok(find(node, (n) => n.type === 'svg' && /dtd-status/.test(n.props.className ?? '')))
  assert.ok(find(node, (n) => n.props['data-dag-avatar'] === 'deepseek').props.style.width >= 22)
})

test('edge styles apply only to the edge layer, so avatar icons inside map nodes keep their fill', () => {
  const root = boardFor([{ id: 'A', status: 'RUNNING', model: 'magpie/group/deepseek' }])
  const map = find(root, (n) => n.props['data-dag-map'] !== undefined)
  const layers = findAll(map, (n) => n.type === 'svg' && n.props.className === 'dtd-edges')
  assert.equal(layers.length, 1, 'the map draws its edges in one dtd-edges layer')
  assert.ok(find(find(map, (n) => n.props['data-dag-node'] === 'A'), (n) => n.props['data-dag-vendor-icon'] === 'deepseek'))
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  for (const selector of ['.dtd-canvas svg {', '.dtd-canvas path {', '.dtd-canvas path[']) {
    assert.ok(!source.includes(selector), selector + ' would also style avatar icons in nodes')
  }
})

test('two Gemini avatars on one page use distinct gradient ids that their own paths reference', () => {
  const root = boardFor([
    { id: 'A', status: 'PENDING', model: 'google/gemini-2.5-pro' },
    { id: 'B', status: 'PENDING', model: 'google/gemini-2.5-flash' },
  ], { listOpen: true })
  const gradientIds = (id) => {
    const avatar = find(
      find(root, (n) => n.props['data-dag-ticket'] === id),
      (n) => n.props['data-dag-avatar'] !== undefined,
    )
    const ids = findAll(avatar, (n) => n.type === 'linearGradient').map((n) => n.props.id)
    const refs = findAll(avatar, (n) => n.type === 'path' && /^url\(#/.test(n.props.fill ?? '')).map((n) =>
      n.props.fill.slice(5, -1),
    )
    assert.equal(ids.length, 3)
    assert.deepEqual(refs, ids, 'each gradient path points at a gradient in the same avatar')
    return ids
  }
  const a = gradientIds('A')
  const b = gradientIds('B')
  assert.equal(new Set([...a, ...b]).size, 6)
  const all = findAll(root, (n) => n.type === 'linearGradient').map((n) => n.props.id)
  assert.equal(new Set(all).size, all.length, 'no gradient id repeats on the page')
})

test('the client builds icons with elements and never injects raw HTML', () => {
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML/)
})

test('a member avatar is its model vendor icon, ringed in the member colour; an unknown model keeps the member figure', () => {
  const selected = reviewRun()
  // implementer stays on acme/deep-2 (unknown), test-writer moves to GPT, docs uses the host default.
  selected.tickets = selected.tickets.map((t) =>
    t.agent === 'test-writer' ? { ...t, route: { provider: 'openai', model: 'gpt-5', reasoningEffort: '' } } : t,
  )
  const pane = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  const avatarOf = (id) =>
    find(
      find(pane, (n) => n.props['data-dag-member'] === id),
      (n) => n.props['data-dag-avatar'] !== undefined,
    )
  const look = (id) => {
    const avatar = avatarOf(id)
    // No figure-plus-badge combination: one picture per member.
    assert.equal(find(avatar, (n) => n.props.className === 'dtd-avatar-badge'), undefined, id)
    assert.deepEqual(findAll(avatar, (n) => n.props.className === 'dtd-avatar-tag'), [], id)
    const icons = findAll(avatar, (n) => n.props['data-dag-vendor-icon'] !== undefined)
    assert.ok(icons.length <= 1, id)
    return [avatar.props['data-dag-avatar'], icons[0]?.props['data-dag-vendor-icon'] ?? null]
  }
  assert.deepEqual(look('implementer'), ['member', null])
  assert.deepEqual(look('test-writer'), ['gpt', 'gpt'])
  assert.deepEqual(look('docs'), ['claude', 'claude'], 'a member on the host default follows the captain model')
  const colours = ['implementer', 'test-writer', 'docs'].map((id) => avatarOf(id).props['data-dag-color'])
  assert.equal(new Set(colours).size, 3, 'each avatar still carries its member colour')
})

test('plan review map: hovering a node lights its upstream and downstream and names them; nothing dims otherwise', () => {
  const selected = reviewRun()
  // Dashboard: data, selectedKey, error, lastRead. PlanReview: owners, routes, catalog,
  // busy, error, confirmDiscard, checked, expanded, bulk, hovered map node.
  const seeds = [{ runs: [selected], selected }, selected.key, '', null, null, null, catalog, false, '', false]
  const render = (hovered) =>
    loadHost([...seeds, new Set(), null, null, hovered]).renderSlot('sidebar.right.pane.tab', {
      sessionId: 'session-captain',
    })
  const mapOf = (pane) => find(pane, (n) => n.props['aria-label'] === '依赖图')
  const dims = (map) =>
    Object.fromEntries(findAll(map, (n) => n.props['data-dag-node'] !== undefined).map((n) => [n.props['data-dag-node'], n.props['data-dim']]))

  const idle = mapOf(render(null))
  assert.deepEqual(Object.values(dims(idle)).filter(Boolean), [], 'no hover, nothing dims')
  assert.equal(findAll(idle, (n) => n.props['data-active'] === false).length, 0)
  assert.match(text(idle), /悬停/)
  assert.equal(typeof find(idle, (n) => n.props['data-dag-node'] === 'B').props.onMouseEnter, 'function')

  // B depends on A; D depends on B. C and T are outside its chain.
  const hovered = mapOf(render('B'))
  assert.deepEqual(dims(hovered), { A: false, C: true, T: true, B: false, D: false })
  assert.equal(find(hovered, (n) => n.props['data-dag-edge'] === 'A>B').props['data-active'], true)
  assert.equal(find(hovered, (n) => n.props['data-dag-edge'] === 'C>T').props['data-active'], false)
  assert.match(text(hovered), /B 依赖 A.*被 D 依赖/)
})

test('the progress board also shows the captain, and avatars on ticket rows and map nodes', () => {
  const selected = {
    ...stagedRun([]),
    mode: 'active',
    total: 2,
    counts: { RUNNING: 1, PENDING: 1 },
    tickets: [
      { id: 'A', title: 'A', status: 'RUNNING', dependsOn: [], attempt: 1, agent: 'docs', model: 'xai/grok-4', livePhase: { stage: 'agent' } },
      { id: 'B', title: 'B', status: 'PENDING', dependsOn: ['A'], attempt: 0, agent: null, model: null },
    ],
  }
  const host = loadHost([{ runs: [selected], selected }, selected.key, '', null, null, 'all', true])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  assert.ok(find(pane, (n) => n.props['data-dag-captain'] !== undefined))
  const avatar = (node) => find(node, (n) => n.props['data-dag-avatar'] !== undefined)?.props['data-dag-avatar']
  assert.equal(avatar(find(pane, (n) => n.props['data-dag-ticket'] === 'A')), 'grok')
  assert.equal(avatar(find(pane, (n) => n.props['data-dag-ticket'] === 'B')), 'claude')
  assert.equal(avatar(find(pane, (n) => n.props['data-dag-node'] === 'A')), 'grok')
})

test('checked members get a header bulk model picker; a member row changes only itself; tasks expand to change owner', () => {
  const selected = reviewRun()
  // Dashboard: data, selectedKey, error, lastRead. PlanReview: owners, routes,
  // catalog, busy, error, confirmDiscard, checked members, expanded task.
  const seeds = [{ runs: [selected], selected }, selected.key, '', null, null, null, catalog, false, '', false]
  const host = loadHost([
    ...seeds, new Set(['implementer', 'docs']), 'T', null, null, selected.revision,
    selected.tickets.map((t) => t.id),
    new Set(['implementer', 'docs']), new Map(), '', [], null, null, // collapsedMembers, ticketRoutes, effortNotice, clones, deliveryModeOverride, cloneError
    true, ' acme FAST-1 ', false, '', false, '', false, '', true, 'Ｄｅｅｐ 2',
  ])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const field = (label) => find(pane, (n) => n.props['aria-label'] === label)
  // The update runs inside the vm realm; compare plain data.
  const nextRoutes = () => JSON.parse(JSON.stringify(host.sets.find((v) => typeof v === 'function')(null)))
  assert.equal(field('全选成员').props.type, 'checkbox')
  assert.equal(field('全选成员').props.checked, false)
  assert.equal(field('选择 实现者').props.checked, true)
  assert.equal(field('选择 测试员').props.checked, false)

  const writer = { provider: 'acme', model: 'fast-1', reasoningEffort: '' }
  host.sets.length = 0
  const optionKeys = (within) => findAll(within, (n) => n.props['data-dag-model-option'] !== undefined)
  const member = find(pane, (n) => n.props['data-dag-member'] === 'docs')
  const memberOptions = optionKeys(member)
  assert.equal(memberOptions.length, 1, 'full-width, multi-term display-name search leaves one choice')
  assert.equal(memberOptions[0].props['data-dag-model-option'], JSON.stringify(['acme', 'deep-2']))
  memberOptions[0].props.onClick()
  let routes = nextRoutes()
  assert.deepEqual(routes, { docs: { provider: 'acme', model: 'deep-2' } },
    'a member row stores only its edited fields and never freezes other members')

  const bulk = field('批量修改模型')
  assert.equal(bulk.props['data-dag-model-value'], '__pick')
  assert.match(text(bulk), /修改模型/)
  assert.equal(field('批量修改思考强度').props.disabled, true, 'effort waits for a bulk model')
  host.sets.length = 0
  const bulkOptions = optionKeys(find(pane, (n) => n.props.className === 'dtd-member-head'))
  assert.equal(bulkOptions.length, 1, 'provider name and model ID narrow the bulk results')
  assert.equal(bulkOptions[0].props['data-dag-model-option'], JSON.stringify(['acme', 'fast-1']))
  bulkOptions[0].props.onClick()
  routes = nextRoutes()
  assert.deepEqual(routes, {
    implementer: writer,
    docs: { provider: 'acme', model: 'fast-1' },
  }, 'bulk edit updates only checked members and clears incompatible effort without freezing unchecked members')
  assert.equal(bulkOptions.some((n) => n.props['data-dag-model-option'] === '__pick'), false,
    'the placeholder is not a choice')

  const owner = field('T 的负责人')
  assert.equal(owner.props.value, 'test-writer')
  assert.match(text(owner), /实现者.*测试员.*文档员/)
  host.sets.length = 0
  owner.props.onChange({ target: { value: 'docs' } })
  const fns = host.sets.filter((v) => typeof v === 'function')
  assert.deepEqual(JSON.parse(JSON.stringify(fns[1](null))), { T: 'docs' },
    'owner change writes only the reassigned ticket')
  assert.equal(fns[2](new Set(['implementer', 'docs'])).has('docs'), false,
    'reassigning into a collapsed member expands that member so the moved ticket stays visible')

  host.sets.length = 0
  field('全选成员').props.onChange({ target: { checked: true } })
  assert.deepEqual([...host.sets[0]], ['implementer', 'test-writer', 'docs'])
})

test('unified plan table shows file drawer toggle and per-field override highlights without duplicate task list', () => {
  const selected = reviewRun()
  selected.tickets[0] = { ...selected.tickets[0], files: ['src/api.mjs', 'test/api.test.mjs'] }
  const overrides = new Map([
    ['A', { owner: 'implementer', fields: { provider: 'acme', model: 'fast-1', reasoningEffort: '' } }],
    ['C', { owner: 'implementer', fields: { reasoningEffort: 'low' } }],
  ])
  const seeds = [{ runs: [selected], selected }, selected.key, '', null, null, null, catalog, false, '', false]
  const host = loadHost([
    ...seeds, new Set(), 'A', null, null, selected.revision,
    selected.tickets.map((t) => t.id),
    new Set(['docs']), overrides, '',
  ])
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  assert.equal(find(pane, (n) => n.props['aria-label'] === '任务与依赖'), undefined)

  const rowA = find(pane, (n) => n.props['data-dag-ticket-route'] === 'A')
  const gridA = find(rowA, (n) => n.props.className === 'dtd-ticket-route')
  assert.equal(gridA.props['data-overridden'], true)
  assert.equal(gridA.props['data-model-overridden'], true)
  assert.equal(gridA.props['data-effort-overridden'], true)
  assert.ok(find(rowA, (n) => n.props['aria-label'] === 'A 恢复继承'))
  assert.match(text(find(rowA, (n) => n.props['data-dag-files-toggle'] === 'A')), /2 文件/)
  const filesA = find(rowA, (n) => n.props['data-dag-files'] === 'A')
  assert.match(text(filesA), /src\/api\.mjs.*test\/api\.test\.mjs/)

  const rowC = find(pane, (n) => n.props['data-dag-ticket-route'] === 'C')
  const gridC = find(rowC, (n) => n.props.className === 'dtd-ticket-route')
  assert.equal(gridC.props['data-overridden'], true)
  assert.equal(gridC.props['data-model-overridden'], false, 'effort-only override highlights effort only')
  assert.equal(gridC.props['data-effort-overridden'], true)

  const rowB = find(pane, (n) => n.props['data-dag-ticket-route'] === 'B')
  const gridB = find(rowB, (n) => n.props.className === 'dtd-ticket-route')
  assert.equal(gridB.props['data-overridden'], false)
  assert.equal(find(rowB, (n) => n.props['aria-label'] === 'B 恢复继承'), undefined)
  assert.equal(text(find(rowB, (n) => n.props['data-dag-deps'] === 'B')), '等 A')

  // Collapsed member hides its ticket rows while expanded members remain visible.
  assert.equal(find(pane, (n) => n.props['data-dag-task'] === 'D'), undefined)
  const docsToggle = find(find(pane, (n) => n.props['data-dag-member'] === 'docs'),
    (n) => n.props['data-dag-member-tasks'] !== undefined)
  assert.equal(text(docsToggle), '▸ 1 张')
  assert.equal(docsToggle.props['aria-expanded'], false)
})

test('settings carry the approval switch, on by default', () => {
  const root = editorFor({}, catalog)
  const box = find(root, (n) => n.props['aria-label'] === '启动前需要我确认')
  assert.equal(box.props.type, 'checkbox')
  assert.equal(box.props.checked, true)
  const off = editorFor({ requireApproval: false }, catalog)
  assert.equal(find(off, (n) => n.props['aria-label'] === '启动前需要我确认').props.checked, false)
})

test('settings carry the GitHub writeback choice, off by default', () => {
  const pick = (root) => find(root, (n) => n.props['aria-label'] === '集成后回写 GitHub 工单')
  assert.equal(pick(editorFor({}, catalog)).props.value, 'off')
  assert.equal(pick(editorFor({ trackerWriteback: 'close' }, catalog)).props.value, 'close')
  assert.equal(pick(editorFor({ trackerWriteback: 'bogus' }, catalog)).props.value, 'off')
  const review = (root) => find(root, (n) => n.props['aria-label'] === '完成后审查一轮')
  assert.equal(review(editorFor({}, catalog)).props.checked, false)
  assert.equal(review(editorFor({ reviewOnComplete: true }, catalog)).props.checked, true)
})

test('the conversation header shows 查看工单 only when this conversation has runs, and opens the tab', () => {
  const none = loadHost([[]])
  assert.equal(none.renderSlot('conversation.session.header.actions', { sessionId: 's1' }), null)
  assert.deepEqual(none.urls, ['api/agent-teams.dashboard?parent=s1'])

  const key = 'c'.repeat(64)
  const host = loadHost([[{ key, runId: 'latest', complete: false }, { key: 'd'.repeat(64), runId: 'older' }]])
  const entry = host.renderSlot('conversation.session.header.actions', { sessionId: 's1' })
  assert.equal(text(entry), '查看工单')
  entry.props.onClick()
  assert.deepEqual(host.opened, [['dsh-resource://agent-teams/' + key + '/latest', 'agent-teams']], 'opens the newest run')
})

// A durable dag_run tool call and its JSON result, as the conversation fold sees them.
const dagCall = { type: 'tool/call', seq: 7, data: { name: 'dag_run', callId: 'c1', arguments: '{}' } }
const dagResult = (body, extra = {}) => ({
  type: 'tool/result',
  data: { message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: JSON.stringify(body) }] }, ...extra },
})
const dagRunResult = {
  runId: 'demo-01',
  mode: 'staged',
  tickets: [
    { id: 'T1', agent: 'scribe' },
    { id: 'T2', agent: 'scribe' },
    { id: 'T3', agent: 'implementer' },
    { id: 'T4', agent: null },
  ],
}
function foldCard(definition, ...events) {
  const start = { event: events[0], location: { kind: 'turn', turn: { turn: 3, status: 'open' } } }
  let state = definition.start({}, start)
  for (const event of events.slice(1)) state = definition.update({ state }, { event })
  return definition.buildViewNode({ key: 'k1', id: 'c1', start, state })
}

test('each dag_run tool call folds into a conversation card that keeps the run ID and ticket owners', () => {
  const host = loadHost([])
  const [definition] = host.definitions
  assert.equal(definition.kind, 'dsh-agent-teams/run')
  assert.deepEqual({ ...definition.match(dagCall) }, { id: 'c1', role: 'start' })
  assert.equal(definition.match({ type: 'tool/call', data: { name: 'dag_status', callId: 'c2' } }), null)
  assert.deepEqual({ ...definition.match(dagResult(dagRunResult)) }, { id: 'c1', role: 'update' })

  const node = foldCard(definition, dagCall, dagResult(dagRunResult))
  assert.equal(node.kind, 'dsh-agent-teams/run')
  assert.equal(node.anchorSeq, 7)
  assert.equal(node.data.runId, 'demo-01')
  assert.deepEqual(
    [...node.data.tickets].map((t) => [t.id, t.agent]),
    [['T1', 'scribe'], ['T2', 'scribe'], ['T3', 'implementer'], ['T4', null]],
  )
  // A failed or unreadable result shows no card; the call alone shows none either.
  assert.equal(foldCard(definition, dagCall), null)
  assert.equal(foldCard(definition, dagCall, dagResult(dagRunResult, { error: 'boom' })), null)
  assert.equal(foldCard(definition, dagCall, dagResult('not json')), null)
})

// RunCard state order: found run, snapshot (false when the read failed), notice.
// The node is what the dag_run fold stored: the plan at start, not the live roster.
function runCardNode() {
  return {
    data: foldCard(loadHost([]).definitions[0], dagCall, dagResult(dagRunResult)).data,
    location: { kind: 'turn', turn: { turn: 3, status: 'open' } },
  }
}
const cardKey = 'e'.repeat(64)
function cardSnapshot(extra = {}) {
  return {
    key: cardKey,
    runId: 'demo-01',
    mode: 'staged',
    available: true,
    complete: false,
    counts: { PENDING: 4 },
    presets: [{ id: 'scribe', name: '写文档的' }],
    tickets: dagRunResult.tickets.map((t) => ({ ...t })),
    ...extra,
  }
}
function renderRunCard(found, snapshot) {
  const host = loadHost([found, snapshot, ''])
  const card = host.renderSlot('conversation.chat.node', { sessionId: 's1', node: runCardNode() })
  return { host, card }
}
const openRunCard = (host, card) => find(card, (n) => n.type === 'button').props.onClick()
const cardState = (card) => find(card, (n) => n.props['data-dag-run-state'] !== undefined).props['data-dag-run-state']
const cardMembers = (card) => findAll(card, (n) => n.props['data-dag-member'] !== undefined).map(text)

test('the run card names its members, shows the run state and opens the run tab', () => {
  const snapshot = cardSnapshot()
  const { host, card } = renderRunCard(snapshot, snapshot)
  assert.deepEqual(host.urls, ['api/agent-teams.dashboard?parent=s1'], 'reads this conversation only')
  assert.match(text(card), /工单 · demo-01/)
  assert.equal(cardState(card), '待确认')
  assert.match(text(card), /待确认 · 4 张工单/)
  assert.deepEqual(cardMembers(card), ['写文档的 · 2 张', '实现者 · 1 张', '默认成员 · 1 张'])
  openRunCard(host, card)
  assert.deepEqual(host.opened, [['dsh-resource://agent-teams/' + cardKey + '/demo-01', 'agent-teams']])

  // Before the run list answers, or for a run no longer listed, the click explains instead.
  const missing = loadHost([null, null, ''])
  const lone = missing.renderSlot('conversation.chat.node', { sessionId: 's1', node: runCardNode() })
  find(lone, (n) => n.type === 'button').props.onClick()
  assert.deepEqual(missing.opened, [])
  assert.match(missing.sets.at(-1), /找不到这轮运行的记录/)
})

test('the run card uses the same status words as the board and still opens that run', () => {
  const cases = [
    [cardSnapshot({ mode: 'active', counts: { RUNNING: 4 } }), '运行中', /运行中 · 4 张工单/],
    [cardSnapshot({ mode: 'active', counts: { NEEDS_ATTENTION: 1, RUNNING: 3 } }), '运行中 · 有待处理工单', /运行中 · 有待处理工单 · 4 张工单/],
    [cardSnapshot({ mode: 'active', halted: true, diagnostic: 'database or disk is full (ledger write failed: disk full)', counts: { RUNNING: 3, PENDING: 1 } }), '已停住 · 状态未保存', /已停住 · 状态未保存 · 4 张工单/],
    [cardSnapshot({ mode: 'paused', halted: true, counts: { PENDING: 4 } }), '已暂停', /已暂停 · 4 张工单/],
    [cardSnapshot({ mode: 'cancelled', counts: { CANCELLED: 4 } }), '已取消', /已取消 · 4 张工单/],
    [cardSnapshot({ mode: 'active', complete: true, counts: { INTEGRATED: 4 } }), '已完成', /已完成 · 4 张工单/],
  ]
  for (const [snapshot, state, visible] of cases) {
    const { host, card } = renderRunCard(snapshot, snapshot)
    assert.equal(cardState(card), state)
    assert.match(text(card), visible)
    assert.doesNotMatch(text(card), /进行中|旧快照/)
    openRunCard(host, card)
    assert.deepEqual(host.opened, [['dsh-resource://agent-teams/' + cardKey + '/demo-01', 'agent-teams']])
  }
  const unread = cardSnapshot({
    available: false,
    mode: 'unavailable',
    complete: false,
    counts: {},
    tickets: [],
    diagnostic: '无法读取这轮任务的 SQLite 记录。请确认原仓库及运行记录仍然可用。',
  })
  const { host, card } = renderRunCard(unread, unread)
  assert.equal(cardState(card), '记录不可读取')
  assert.match(text(card), /无法读取这轮任务的 SQLite 记录/)
  assert.equal(cardMembers(card).length, 0, 'an unreadable ledger has no current roster')
  assert.doesNotMatch(text(card), /4 张工单|旧快照/)
  openRunCard(host, card)
  assert.deepEqual(host.opened, [['dsh-resource://agent-teams/' + cardKey + '/demo-01', 'agent-teams']])
})

test('a remounted card shows reassigned and appended tickets from the new snapshot', async () => {
  const node = runCardNode()
  const presets = [
    { id: 'docs', name: '写文档的' },
    { id: 'implementer', name: '改派后的实现' },
  ]
  const updated = cardSnapshot({
    mode: 'active',
    counts: { RUNNING: 2, PENDING: 3 },
    presets,
    tickets: [
      { id: 'T1', agent: 'implementer' },
      { id: 'T2', agent: 'implementer' },
      { id: 'T3', agent: 'docs' },
      { id: 'T4', agent: null },
      { id: 'T5', agent: 'docs' },
    ],
  })
  const mount = (body) => {
    const host = loadHost([], { respond: async () => answer(200, body) })
    host.renderSlot('conversation.chat.node', { sessionId: 's1', node })
    return host
  }
  const first = mount({ runs: [cardSnapshot({ mode: 'active' })], selected: cardSnapshot({ mode: 'active' }) })
  await settle()
  const again = mount({ runs: [updated], selected: updated })
  await settle()
  const stored = (host) => host.indexed.filter(([at]) => at === 1).at(-1)[1]
  const found = (host) => host.indexed.filter(([at]) => at === 0).at(-1)[1]
  assert.equal(stored(first).tickets.length, 4, 'the first mount keeps the snapshot it just read')
  assert.equal(stored(again).tickets.length, 5)
  assert.equal(stored(again).tickets[0].agent, 'implementer', 'approval reassignment is on the new snapshot')
  const { host, card } = renderRunCard(found(again), stored(again))
  assert.equal(cardState(card), '运行中')
  assert.match(text(card), /运行中 · 5 张工单/)
  assert.deepEqual(cardMembers(card), ['改派后的实现 · 2 张', '写文档的 · 2 张', '默认成员 · 1 张'])
  assert.doesNotMatch(text(card), /旧快照/)
  openRunCard(host, card)
  assert.deepEqual(host.opened, [['dsh-resource://agent-teams/' + cardKey + '/demo-01', 'agent-teams']])

  // The open board may have another run selected; the card still reads its own snapshot.
  const other = cardSnapshot({ key: 'a'.repeat(64), runId: 'other', tickets: [{ id: 'Z', agent: 'docs' }] })
  const keyed = loadHost([], {
    respond: async (url) =>
      url.includes('key=')
        ? answer(200, { runs: [other, updated], selected: updated })
        : answer(200, { runs: [other, updated], selected: other }),
  })
  keyed.renderSlot('conversation.chat.node', { sessionId: 's1', node })
  await settle()
  assert.equal(stored(keyed).runId, 'demo-01')
  assert.equal(stored(keyed).tickets.length, 5)
  assert.ok(keyed.urls.some((url) => url.includes('key=' + cardKey)))
})

test('a failed read marks the folded plan as an old snapshot and does not invent a live status', async () => {
  const node = runCardNode()
  const offline = loadHost([], { respond: async () => { throw new TypeError('offline') } })
  offline.renderSlot('conversation.chat.node', { sessionId: 's1', node })
  await settle()
  assert.equal(offline.indexed.some(([at, value]) => at === 1 && value === false), true)
  const { host, card } = renderRunCard(null, false)
  assert.equal(cardState(card), '旧快照')
  assert.match(text(card), /旧快照 · 4 张工单/)
  assert.match(text(card), /读取失败，以下是旧快照，不是当前状态。/)
  assert.deepEqual(cardMembers(card), ['文书 · 2 张', '实现者 · 1 张', '默认成员 · 1 张'])
  assert.doesNotMatch(text(card), /待确认|运行中|已暂停|已取消|已完成|进行中|记录不可读取/)
  openRunCard(host, card)
  assert.deepEqual(host.opened, [])
  assert.match(host.sets.at(-1), /找不到这轮运行的记录/)

  // The run is listed, but its detail never arrives: still an old snapshot, and the button opens that run.
  const hit = { key: cardKey, runId: 'demo-01', mode: 'paused', complete: false, counts: { PENDING: 4 }, available: true }
  const listed = loadHost([], {
    respond: async (url) => (url.includes('key=') ? answer(500, {}) : answer(200, { runs: [hit], selected: null })),
  })
  listed.renderSlot('conversation.chat.node', { sessionId: 's1', node })
  await settle()
  const kept = listed.indexed.filter(([at]) => at === 0).at(-1)[1]
  assert.equal(kept.key, cardKey)
  assert.equal(listed.indexed.filter(([at]) => at === 1).at(-1)[1], false)
  const opened = renderRunCard(kept, false)
  assert.equal(cardState(opened.card), '旧快照')
  assert.match(text(opened.card), /不是当前状态/)
  assert.doesNotMatch(text(opened.card), /已暂停|运行中/)
  openRunCard(opened.host, opened.card)
  assert.deepEqual(opened.host.opened, [['dsh-resource://agent-teams/' + cardKey + '/demo-01', 'agent-teams']])
})

test('a run missing from the board list is marked an old snapshot, not a live ticket count', async () => {
  const node = runCardNode()
  // The run list answers, but this run is no longer in it. That is a read
  // failure for the card, so its folded plan must not look live.
  const gone = loadHost([], { respond: async () => answer(200, { runs: [], selected: null }) })
  gone.renderSlot('conversation.chat.node', { sessionId: 's1', node })
  await settle()
  assert.equal(gone.indexed.filter(([at]) => at === 1).at(-1)[1], false, 'a missing run sets the snapshot to failed')
  const { host, card } = renderRunCard(null, false)
  assert.equal(cardState(card), '旧快照')
  assert.match(text(card), /旧快照 · 4 张工单/)
  assert.match(text(card), /读取失败，以下是旧快照，不是当前状态。/)
  assert.deepEqual(cardMembers(card), ['文书 · 2 张', '实现者 · 1 张', '默认成员 · 1 张'])
  assert.doesNotMatch(text(card), /待确认|运行中|已暂停|已取消|已完成|记录不可读取/)
  openRunCard(host, card)
  assert.deepEqual(host.opened, [])
})

test('a closed turn shows its run cards in the turn tail instead of at the folded tool call', () => {
  const data = foldCard(loadHost([]).definitions[0], dagCall, dagResult(dagRunResult)).data
  const closed = { turn: 3, status: 'closed' }
  const node = { key: 'k1', kind: 'dsh-agent-teams/run', data, location: { kind: 'turn', turn: closed } }
  const host = loadHost([])
  assert.equal(host.renderSlot('conversation.chat.node', { sessionId: 's1', node }), null)
  const useChat = (select) => select({ nodes: new Map([['k1', node], ['x', { kind: 'assistant', location: node.location }]]) })
  const tail = host.renderSlot('conversation.chat.turnTail', { sessionId: 's1', turn: closed, useChat })
  assert.equal(findAll(tail, (n) => n.props['data-dag-run-card'] === 'demo-01').length, 1)
  assert.equal(host.renderSlot('conversation.chat.turnTail', { sessionId: 's1', turn: { turn: 4, status: 'closed' }, useChat }), null)
  assert.equal(host.renderSlot('conversation.chat.turnTail', { sessionId: 's1', turn: { turn: 3, status: 'open' }, useChat }), null)
})

test('the bundle config page is the Agent preset page and no top-level plugins.tab is added', () => {
  const config = {
    status: 'ready',
    revision: 3,
    writable: true,
    value: {
      maxWorkers: 6,
      checkTimeoutMs: 120000,
      checks: { unit: [['node', '--test']] },
      agents: { docs: { instructions: 'Docs.', provider: '', model: '', reasoningEffort: '', maxConcurrent: 2 } },
    },
  }
  const host = loadHost([], { config })
  assert.equal(host.slots['plugins.tab'], undefined)
  assert.equal(host.slots['plugins.bundle.config'].meta.key, 'dsh-agent-teams')
  assert.deepEqual([...host.namespaces], ['dsh-agent-teams'])
  const page = host.renderSlot('plugins.bundle.config', {})
  const input = (label) => find(page, (n) => n.props['aria-label'] === label)
  assert.equal(input('每个会话最大并发 Worker 数量').props.value, '6')
  // The global limit stays editable here; plan review no longer has its own.
  host.sets.length = 0
  input('每个会话最大并发 Worker 数量').props.onChange({ target: { value: '20' } })
  const edit = host.sets.find((v) => typeof v === 'function')(null)
  assert.equal(edit.draft.maxWorkers, '20')
  // The first preset is picked, so its fields show beside the list right away.
  const row = find(page, (n) => n.props['data-dag-preset'] === 'docs')
  assert.equal(row.props['aria-current'], true)
  assert.equal(text(row), 'docs宿主默认 · ≤ 2')
  assert.match(row.props.title, /每会话 ≤ 2 个 Worker/)
  assert.ok(input('docs 的模型'))
  assert.ok(find(page, (n) => n.type === 'button' && text(n) === '补入内置模板'), 'built-in presets are missing')
  assert.equal(find(page, (n) => n.props.className === 'dtd-savebar'), undefined, 'nothing to save yet')
  assert.equal(input('验收超时（毫秒）'), undefined)
  assert.equal(find(page, (n) => n.type === 'h3' && text(n) === '验收命令'), undefined)
  assert.ok(host.urls.includes('api/agent-teams.models'))

  const loading = loadHost([]).renderSlot('plugins.bundle.config', {})
  assert.match(text(loading), /正在读取插件配置/)
})

test('the preset list summarises model, effort and limit; only the picked preset shows its fields', () => {
  const value = {
    agents: {
      docs: { description: '文档', instructions: 'x', provider: 'acme', model: 'deep-2', reasoningEffort: 'high', maxConcurrent: 0 },
      tests: { description: '测试', instructions: 'y', provider: 'acme', model: 'fast-1', reasoningEffort: '', maxConcurrent: 3 },
    },
  }
  const page = editorFor(value, catalog, 1)
  const rows = findAll(page, (n) => n.props['data-dag-preset'] !== undefined)
  assert.deepEqual(rows.map((r) => r.props['data-dag-preset']), ['docs', 'tests'])
  assert.deepEqual(rows.map(text), ['docsDeep 2 · High', 'testsFast 1 · ≤ 3'])
  assert.deepEqual(rows.map((r) => r.props['aria-current']), [false, true])
  assert.equal(find(page, (n) => n.props['aria-label'] === 'docs 的模型'), undefined)
  assert.ok(find(page, (n) => n.props['aria-label'] === 'tests 的模型'))
  assert.match(text(find(page, (n) => n.props['data-dag-preset-detail'] === 'tests')), /测试/)
})

test('the full settings form also edits each preset limit', () => {
  const root = editorFor({ agents: { docs: { instructions: 'x', maxConcurrent: 3 } } }, catalog)
  const field = find(root, (n) => n.props['aria-label'] === 'docs 的每个会话该模板最大并发 Worker 数量')
  assert.equal(field.props.value, '3')
  assert.ok(find(root, (n) => n.props['aria-label'] === '每个会话最大并发 Worker 数量'))
})

// Dashboard hook order: data, selectedKey, error, lastRead.
const DATA = 0
const ERROR = 2
const settle = () => new Promise((done) => setImmediate(done))
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
function snapshot(extra = {}) {
  const selected = {
    key: 'k'.repeat(64),
    runId: 'poll',
    mode: 'active',
    total: 1,
    counts: { RUNNING: 1 },
    tickets: [{ id: 'A', title: 'A', status: 'RUNNING', dependsOn: [], attempt: 1, livePhase: { stage: 'agent' } }],
    ...extra,
  }
  return { runs: [selected], selected }
}
function pollingTab(replies, { pinned = false, document } = {}) {
  const queue = [...replies]
  const host = loadHost([], {
    document,
    respond: async () => {
      const next = queue.length > 1 ? queue.shift() : queue[0]
      if (next instanceof Error) throw next
      return next
    },
  })
  const address = 'dsh-resource://agent-teams/' + 'k'.repeat(64) + '/poll'
  host.renderSlot('sidebar.right.pane.tab', {
    sessionId: 's1',
    ...(pinned && { useTabInfo: () => ({ tab: { contentId: address } }) }),
  })
  host.next = () => {
    const pending = host.pending()
    assert.equal(pending.length, 1, 'exactly one poll is scheduled')
    return pending[0]
  }
  return host
}

test('a failed read keeps the last snapshot, says it may be stale and backs off to 30 seconds', async () => {
  const view = snapshot()
  const host = pollingTab([answer(200, view), answer(500), new TypeError('offline')])
  await settle()
  assert.ok(host.indexed.some(([at, v]) => at === DATA && v?.selected?.runId === 'poll'))
  assert.equal(host.next().ms, 2000)
  const delays = []
  for (let i = 0; i < 6; i++) {
    host.fire(host.next())
    await settle()
    delays.push(host.next().ms)
  }
  assert.deepEqual(delays, [4000, 8000, 16000, 30000, 30000, 30000])
  assert.ok(!host.indexed.some(([at, v]) => at === DATA && v === null), 'the snapshot is never cleared')
  assert.ok(host.indexed.some(([at, v]) => at === ERROR && v), 'the failure is reported')

  // Rendered with the kept snapshot and the error, the board still shows the run.
  const pane = loadHost([view, view.selected.key, '进度暂不可用。HTTP 500', new Date()]).renderSlot(
    'sidebar.right.pane.tab',
    { sessionId: 's1' },
  )
  assert.match(text(pane), /数据可能已过期/)
  assert.ok(find(pane, (n) => n.props['data-dag-node'] === 'A'))
})

test('a 404 for a pinned run stops polling', async () => {
  const host = pollingTab([answer(404)], { pinned: true })
  await settle()
  assert.equal(host.pending().length, 0)
  assert.ok(host.indexed.some(([at, v]) => at === ERROR && /不可用/.test(v)))
})

test('a live phase change refreshes the full board even when the ledger cursor is unchanged', async () => {
  const cursor = { seq: 0, id: '' }
  const host = pollingTab([
    answer(200, snapshot({ eventCursor: cursor, livePhaseRevision: 'agent' })),
    answer(200, { cursor, livePhaseRevision: 'receipt', events: [], more: false, reset: false }),
    answer(200, snapshot({ eventCursor: cursor, livePhaseRevision: 'receipt' })),
  ])
  await settle()
  host.fire(host.next())
  await settle()
  assert.ok(host.indexed.some(([at, v]) => at === DATA && v?.selected?.livePhaseRevision === 'receipt'))
})

test('a broken event-cursor page falls back to a full snapshot instead of backing off', async () => {
  const cursor = { seq: 0, id: '' }
  const first = snapshot({ eventCursor: cursor, livePhaseRevision: 'agent' })
  const fresh = snapshot({ eventCursor: { seq: 1, id: 'n' }, livePhaseRevision: 'receipt' })
  const host = loadHost([], {
    respond: (url) => {
      if (String(url).includes('after='))
        return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json') } }
      return answer(200, host.urls.some((u) => String(u).includes('after=')) ? fresh : first)
    },
  })
  host.renderSlot('sidebar.right.pane.tab', { sessionId: 's1' })
  await settle()
  assert.ok(host.indexed.some(([at, v]) => at === DATA && v?.selected?.livePhaseRevision === 'agent'))
  const poll = host.pending()
  assert.equal(poll.length, 1)
  host.fire(poll[0])
  await settle()
  assert.equal(host.urls.filter((u) => String(u).includes('after=')).length, 1)
  assert.equal(host.urls.filter((u) => !String(u).includes('after=')).length, 2, 'the broken page is followed by a full snapshot')
  assert.ok(host.indexed.some(([at, v]) => at === DATA && v?.selected?.livePhaseRevision === 'receipt'))
  assert.ok(!host.indexed.some(([at, v]) => at === ERROR && v), 'a failed event-cursor read is not reported as a stale board')
  const next = host.pending().filter((t) => t.ms === 2000)
  assert.equal(next.length, 1, 'a recovered snapshot keeps the ordinary poll interval')
})

test('a slow event-cursor read does not shorten the timeout of the full snapshot', async () => {
  const cursor = { seq: 0, id: '' }
  let releaseChanges
  const delayedChanges = new Promise((resolve) => { releaseChanges = resolve })
  const delayedSnapshot = new Promise(() => {})
  let snapshots = 0
  const host = loadHost([], {
    respond: (url) => {
      if (String(url).includes('after=')) return delayedChanges
      snapshots++
      return snapshots === 1 ? answer(200, snapshot({ eventCursor: cursor })) : delayedSnapshot
    },
  })
  host.renderSlot('sidebar.right.pane.tab', { sessionId: 's1' })
  await settle()
  host.fire(host.pending()[0])
  await settle()
  const cursorTimeout = host.pending().find((t) => t.ms === 12000)
  assert.ok(cursorTimeout, 'the event-cursor read has its own 12-second limit')
  // The event-cursor read fails late, as if it had used most of its budget.
  // The full snapshot is left hanging so its fresh 12-second timer can be seen.
  releaseChanges(answer(500))
  await settle()
  assert.equal(cursorTimeout.cleared, true)
  const snapshotTimeout = host.pending().find((t) => t.ms === 12000)
  assert.ok(snapshotTimeout, 'the full snapshot starts a fresh 12-second limit')
  assert.notEqual(snapshotTimeout, cursorTimeout)
})

test('a snapshot body that never arrives times out after 12 seconds and polling resumes', async () => {
  let reads = 0
  const view = snapshot()
  const host = loadHost([], {
    respond: () => {
      reads++
      return reads === 1
        ? { ok: true, status: 200, json: () => new Promise(() => {}) }
        : answer(200, view)
    },
  })
  host.renderSlot('sidebar.right.pane.tab', { sessionId: 's1' })
  await settle()
  assert.equal(host.urls.length, 1)
  const limit = host.pending().filter((t) => t.ms === 12000)
  assert.equal(limit.length, 1, 'the hung body still has a 12-second limit')
  host.fire(limit[0])
  await settle()
  const retry = host.pending().filter((t) => t.ms !== 12000)
  assert.equal(retry.length, 1, 'polling is not stuck after the hung body')
  assert.equal(retry[0].ms, 4000, 'a timed-out body backs off like any other failed snapshot')
  assert.ok(host.indexed.some(([at, v]) => at === ERROR && /超时/.test(v)))
  host.fire(retry[0])
  await settle()
  assert.equal(host.urls.length, 2, 'the poller issues another read after the timeout')
  assert.ok(host.indexed.some(([at, v]) => at === DATA && v?.selected?.runId === 'poll'))
})

test('a completed run still refreshes promptly while cleanup is pending', async () => {
  const host = pollingTab([
    answer(200, snapshot({ complete: true, cleanupPending: true })),
    answer(200, snapshot({ complete: true })),
  ])
  await settle()
  const pending = host.next()
  assert.equal(pending.ms, 2000)
  await pending.fn()
  await settle()
  assert.equal(host.next().ms, 30000)
})

test('a settled run polls every 30 seconds', async () => {
  const host = pollingTab([answer(200, snapshot({ complete: true }))])
  await settle()
  assert.equal(host.next().ms, 30000)
  const cancelled = pollingTab([answer(200, snapshot({ mode: 'cancelled' }))])
  await settle()
  assert.equal(cancelled.next().ms, 30000)
})

test('a hidden page pauses polling and refreshes at once when shown again', async () => {
  const listeners = []
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => type === 'visibilitychange' && listeners.push(fn),
    removeEventListener: () => {},
  }
  const host = pollingTab([answer(200, snapshot())], { document })
  await settle()
  assert.equal(host.urls.length, 1)
  document.visibilityState = 'hidden'
  host.fire(host.next())
  await settle()
  assert.equal(host.urls.length, 1, 'no read while hidden')
  assert.equal(host.pending().length, 0)
  document.visibilityState = 'visible'
  for (const fn of listeners) fn()
  await settle()
  assert.equal(host.urls.length, 2, 'showing the page reads at once')
  assert.equal(host.next().ms, 2000)
})

test('the header entry backs off on failure and stops on 404', async () => {
  const replies = [answer(500), answer(404)]
  const host = loadHost([], { respond: async () => replies.shift() })
  host.renderSlot('conversation.session.header.actions', { sessionId: 's1' })
  await settle()
  const [timer] = host.pending()
  assert.equal(timer.ms, 10000)
  host.fire(timer)
  await settle()
  assert.equal(host.pending().length, 0)
})

test('a hung header entry poll times out after 12 seconds and the next poll can recover', async () => {
  let reads = 0
  const key = 'c'.repeat(64)
  const host = loadHost([], {
    respond: () => {
      reads++
      return reads === 1 ? new Promise(() => {}) : answer(200, { runs: [{ key, runId: 'latest', complete: false }] })
    },
  })
  host.renderSlot('conversation.session.header.actions', { sessionId: 's1' })
  await settle()
  assert.equal(host.urls.length, 1)
  const limit = host.pending().filter((t) => t.ms === 12000)
  assert.equal(limit.length, 1, 'the hung read has a 12-second limit')
  host.fire(limit[0])
  await settle()
  assert.equal(host.urls.length, 1, 'timing out does not itself start the next read')
  const retry = host.pending()
  assert.equal(retry.length, 1)
  assert.equal(retry[0].ms, 10000, 'a timed-out read backs off like any other failure')
  host.fire(retry[0])
  await settle()
  assert.equal(host.urls.length, 2, 'the poller issues another read after the timeout')
  assert.ok(host.sets.some((v) => Array.isArray(v) && v[0]?.runId === 'latest'), 'the recovered read is shown')
  const next = host.pending().filter((t) => !t.cleared && !t.fired)
  assert.equal(next.length, 1)
  assert.equal(next[0].ms, 5000)
})

test('status is not told by colour alone: current step, node labels and focusable plan nodes', () => {
  const root = boardFor([
    { id: 'A', title: 'Greeting', status: 'RUNNING', livePhase: { stage: 'merge' } },
    { id: 'B', status: 'PENDING', dependsOn: ['A'] },
  ])
  const steps = findAll(root, (n) => n.props['data-dag-step'] !== undefined)
  assert.deepEqual(
    steps.map((s) => s.props['aria-current']),
    [undefined, undefined, undefined, undefined, 'step', undefined, undefined, undefined],
  )
  const node = (tree, id) => find(tree, (n) => n.props['data-dag-node'] === id)
  assert.match(node(root, 'A').props['aria-label'], /执行中/)
  assert.match(node(root, 'B').props['aria-label'], /等待依赖/)

  const selected = reviewRun()
  const review = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  const plan = node(review, 'T')
  assert.equal(plan.props.tabIndex, 0)
  assert.match(plan.props['aria-label'], /T.*测试员.*编写测试.*等待依赖/)
  assert.equal(find(review, (n) => n.props['aria-label'] === '审查步骤'), undefined, 'the decorative wizard is gone')
})

test('a dependency cycle in a damaged ledger still renders every ticket', () => {
  const root = boardFor([
    { id: 'X', status: 'PENDING', dependsOn: ['Y'] },
    { id: 'Y', status: 'PENDING', dependsOn: ['X'] },
  ])
  assert.equal(findAll(root, (n) => n.props['data-dag-node'] !== undefined).length, 2)
})

test('appended tickets carry a 追加 tag with their time on hover, on the board and in the plan review', () => {
  const at = Date.UTC(2026, 10, 4, 12, 30)
  const root = boardFor([
    { id: 'A', status: 'INTEGRATED', appended: false, appendedAt: null },
    { id: 'B', status: 'PENDING', dependsOn: ['A'], appended: true, appendedAt: at },
  ], { listOpen: true })
  const tagOf = (node) => find(node, (n) => n.props['data-dag-appended'] !== undefined)
  const row = (id) => find(root, (n) => n.props['data-dag-ticket'] === id)
  assert.equal(tagOf(row('A')), undefined)
  const tag = tagOf(row('B'))
  assert.equal(text(tag), '追加')
  assert.equal(tag.props.title, '追加于 ' + new Date(at).toLocaleString('zh-CN'))
  const selected = reviewRun()
  selected.tickets[4] = { ...selected.tickets[4], appended: true, appendedAt: at }
  const host = loadHost([{ runs: [selected], selected }, selected.key])
  const review = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const tasks = findAll(review, (n) => n.props['data-dag-task'] !== undefined)
  assert.deepEqual(tasks.map((t) => Boolean(tagOf(t))), [false, false, false, false, true])
  assert.equal(tagOf(tasks[4]).props.title, tag.props.title)
})
const startedAt = 1_700_000_000_000
const timingOf = (over = {}) => ({
  startedAt,
  endedAt: null,
  accumulatedMs: 754_000,
  runningSince: startedAt,
  attentionMs: 0,
  tickets: {},
  totals: { workerMs: 0, queueMs: null, verifyMs: null, checkRuns: 0, checkFailures: 0, conflicts: 0, attempts: 0 },
  ...over,
})

// Paints a board on a clock the test moves; the elapsed number counts from clock.now
// at the time of the reading. Each paint() renders it again, as a tick would.
function elapsedBoard(timing, over = {}, listOpen = false) {
  const clock = { now: startedAt + 3_600_000 }
  const run = {
    key: 'k'.repeat(64),
    runId: 'hello-01',
    mode: 'active',
    complete: false,
    total: sample.length,
    counts: {},
    tickets: sample.map((t) => ({ dependsOn: [], attempt: 0, ...t })),
    timing,
    now: clock.now,
    receivedAt: clock.now,
    ...over,
  }
  const seeds = [{ runs: [run], selected: run }, run.key, '', null, null, 'all', listOpen]
  const host = loadHost([], { clock })
  const Dashboard = host.slots['sidebar.right.pane.tab'].component
  const paint = () => (host.seed(seeds), render({ type: Dashboard, props: {}, children: [] }))
  return { clock, host, paint }
}
const elapsedOf = (root) => find(root, (n) => n.props['data-dag-elapsed'] !== undefined)
const blockOf = (root) => find(root, (n) => n.props['aria-label'] === '运行概况')
function definitions(node) {
  const cells = findAll(node, (n) => n.type === 'dt' || n.type === 'dd').map(text)
  return Object.fromEntries(cells.flatMap((c, i) => (i % 2 ? [] : [[c, cells[i + 1]]])))
}

test('an unsaved safety halt takes priority over stale running and final-check badges', () => {
  const { paint } = elapsedBoard(timingOf(), {
    mode: 'active', halted: true, diagnostic: 'disk full (ledger write failed: disk full)',
    counts: { RUNNING: 1, PENDING: 1 }, finalPhase: { stage: 'final' },
  })
  const head = find(blockOf(paint()), (n) => n.props.className === 'dtd-run-head')
  const badges = findAll(head, (n) => n.props.className?.startsWith('dtd-badge '))
  assert.deepEqual(badges.map(text), ['已停住 · 状态未保存'])
  assert.equal(badges[0].props.className, 'dtd-badge warn')
})

test('a running board counts each second locally, without another request or double counting', () => {
  // A pause earlier in the run: runningSince is far back, but accumulatedMs already
  // holds the open segment, so now - runningSince must not be added on top.
  const { clock, host, paint } = elapsedBoard(timingOf())
  const root = paint()
  const value = elapsedOf(root)
  assert.equal(text(value), '12:34')
  assert.match(text(blockOf(root)), /累计用时/)
  assert.ok(find(blockOf(root), (n) => n === value))
  assert.ok(cssFor(root, '.dtd-elapsed [data-dag-elapsed]')[0].includes('font-variant-numeric:tabular-nums'))
  assert.equal(host.intervals.length, 1)
  assert.equal(host.intervals[0].ms, 1000)

  clock.now += 5_000
  const requests = host.urls.length
  const updates = host.sets.length
  host.intervals[0].fn()
  assert.equal(host.urls.length, requests)
  assert.equal(host.sets.length, updates + 1)
  assert.equal(text(elapsedOf(paint())), '12:39')
})

test('the elapsed time counts on from the local moment the reading arrived', async () => {
  const run = {
    key: 'k'.repeat(64),
    runId: 'hello-01',
    mode: 'active',
    total: 0,
    counts: {},
    tickets: [],
    timing: timingOf(),
    // A server clock an hour off the page's must not change anything.
    now: startedAt + 7_200_000,
  }
  const clock = { now: startedAt + 3_600_000 }
  const host = loadHost([], {
    clock,
    respond: async () => ({ ok: true, status: 200, json: async () => ({ runs: [run], selected: run }) }),
  })
  render({ type: host.slots['sidebar.right.pane.tab'].component, props: {}, children: [] })
  await new Promise((done) => setImmediate(done))
  const view = host.sets.find((value) => value?.selected)
  assert.equal(view.selected.receivedAt, clock.now)
})

test('elapsed time reads minutes under an hour and hours from an hour up', () => {
  const shown = (accumulatedMs) =>
    text(elapsedOf(elapsedBoard(timingOf({ accumulatedMs, runningSince: null })).paint()))
  assert.equal(shown(0), '0:00')
  assert.equal(shown(7_999), '0:07')
  assert.equal(shown(3_599_000), '59:59')
  assert.equal(shown(3_600_000), '1:00:00')
  assert.equal(shown(3_754_000), '1:02:34')
})

test('a paused, completed or cancelled run freezes its elapsed time', () => {
  const frozen = timingOf({ runningSince: null, endedAt: startedAt + 754_000 })
  for (const [over, note] of [
    [{ mode: 'paused' }, true],
    [{ mode: 'active', complete: true }, false],
    // A pause holds across a completion, and the board then says the run is done.
    [{ mode: 'paused', complete: true }, false],
    [{ mode: 'cancelled' }, false],
  ]) {
    const { clock, host, paint } = elapsedBoard(frozen, over)
    assert.equal(text(elapsedOf(paint())), '12:34')
    clock.now += 60_000
    const root = paint()
    assert.equal(text(elapsedOf(root)), '12:34')
    assert.equal(host.intervals.length, 0)
    assert.equal(/已暂停/.test(text(find(root, (n) => n.props.className === 'dtd-elapsed'))), note)
  }
})


function backoffBoard({ retryAt, now, receivedAt, clockNow, listOpen = true }) {
  const clock = { now: clockNow }
  const tickets = [
    { id: 'A', title: 'Greeting', status: 'INTEGRATED', attempt: 1 },
    { id: 'R', title: 'Retry', status: 'PENDING', dependsOn: [], attempt: 2, retryAt },
  ]
  const selected = {
    key: 'k'.repeat(64),
    runId: 'hello-01',
    mode: 'active',
    complete: false,
    total: tickets.length,
    counts: { INTEGRATED: 1, PENDING: 1 },
    tickets: tickets.map((t) => ({ dependsOn: [], attempt: 0, ...t })),
    now,
    receivedAt,
  }
  const host = loadHost([{ runs: [selected], selected }, selected.key, '', null, null, 'all', listOpen], { clock })
  const Dashboard = host.slots['sidebar.right.pane.tab'].component
  const paint = () => (host.seed([{ runs: [selected], selected }, selected.key, '', null, null, 'all', listOpen]), render({ type: Dashboard, props: {}, children: [] }))
  return { clock, selected, host, paint }
}
const retryRow = (root) => find(root, (n) => n.props['data-dag-ticket'] === 'R')

test('a pending ticket stays in backoff when the page clock is minutes fast', () => {
  // Server says retryAt is 60s away; the page clock is 5 minutes ahead, which
  // would already have passed retryAt if the two clocks were compared directly.
  const serverNow = startedAt
  const retryAt = startedAt + 60_000
  const root = backoffBoard({
    retryAt,
    now: serverNow,
    receivedAt: startedAt + 300_000,
    clockNow: startedAt + 300_000,
  }).paint()
  assert.match(text(retryRow(root)), /等待退避重试/)
  assert.match(text(retryRow(root)), /下次可重试/)
  assert.doesNotMatch(text(retryRow(root)), /可派工/)
})

test('a pending ticket leaves backoff when the page clock is minutes slow', () => {
  // Server says retryAt has already passed; the page clock is 5 minutes behind,
  // which would still show backoff if Date.now() were used.
  const serverNow = startedAt + 300_000
  const retryAt = startedAt + 240_000
  const root = backoffBoard({
    retryAt,
    now: serverNow,
    receivedAt: startedAt,
    clockNow: startedAt,
  }).paint()
  assert.match(text(retryRow(root)), /待派工/)
  assert.doesNotMatch(text(retryRow(root)), /等待退避重试/)
  assert.doesNotMatch(text(retryRow(root)), /下次可重试/)
})

test('backoff ends once the local time since the snapshot passes retryAt', () => {
  // The page clock is 5 minutes behind the server, so Date.now() stays before
  // retryAt even after 16s; only adding the time since the snapshot arrived
  // should end the backoff.
  const serverNow = startedAt
  const retryAt = startedAt + 15_000
  const board = backoffBoard({
    retryAt,
    now: serverNow,
    receivedAt: startedAt - 300_000,
    clockNow: startedAt - 300_000,
  })
  assert.match(text(retryRow(board.paint())), /等待退避重试/)
  board.clock.now += 16_000
  const later = board.paint()
  assert.match(text(retryRow(later)), /待派工/)
  assert.doesNotMatch(text(retryRow(later)), /等待退避重试/)
})

test('a run without timing shows no elapsed time', () => {
  const { host, paint } = elapsedBoard(null)
  const root = paint()
  assert.equal(elapsedOf(root), undefined)
  assert.doesNotMatch(text(root), /累计用时|用时分解/)
  assert.equal(host.intervals.length, 0)
  const selected = reviewRun()
  selected.timing = null
  const review = loadHost([{ runs: [selected], selected }, selected.key])
  assert.equal(elapsedOf(review.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })), undefined)
})

test('unmounting the elapsed time clears its interval', () => {
  const { host, paint } = elapsedBoard(timingOf())
  paint()
  assert.equal(host.intervals[0].cleared, false)
  for (const cleanup of host.cleanups) cleanup()
  assert.equal(host.intervals[0].cleared, true)
})

test('the breakdown shows a dash for what is unknown and keeps a measured zero', () => {
  const breakdown = (timing) =>
    definitions(find(elapsedBoard(timing).paint(), (n) => n.props['data-dag-elapsed-breakdown'] !== undefined))
  // Folded by default.
  const folded = find(elapsedBoard(timingOf()).paint(), (n) => n.props['data-dag-elapsed-breakdown'] !== undefined)
  assert.equal(folded.type, 'details')
  assert.equal(folded.props.open, undefined)
  // An old ledger has no verification events, so its check count of 0 means nothing either.
  assert.deepEqual(breakdown(timingOf()), {
    工单工作合计: '0:00',
    集成排队: '—',
    验收: '—',
    等待处理: '0:00',
    验收命令次数: '—',
    冲突次数: '0',
  })
  assert.deepEqual(
    breakdown(
      timingOf({
        attentionMs: 65_000,
        totals: { workerMs: 3_754_000, queueMs: 0, verifyMs: 12_000, checkRuns: 3, checkFailures: 1, conflicts: 2, attempts: 4 },
      }),
    ),
    {
      工单工作合计: '1:02:34',
      集成排队: '0:00',
      验收: '0:12',
      等待处理: '1:05',
      验收命令次数: '3',
      冲突次数: '2',
    },
  )
})

test('a ticket row lists its own durations and attempts in its details', () => {
  const tickets = {
    A: { attempts: 2, workerMs: 125_000, queueMs: 3_000, verifyMs: 40_000, attentionMs: 0 },
    C: { attempts: 1, workerMs: 9_000, queueMs: null, verifyMs: null, attentionMs: 0 },
  }
  const root = elapsedBoard(timingOf({ tickets }), {
    // A ticket ID that names an Object.prototype member has no row of its own.
    tickets: [...sample, { id: 'constructor', status: 'PENDING' }].map((t) => ({ dependsOn: [], attempt: 0, ...t })),
  }, true).paint()
  const row = (id) => find(root, (n) => n.props['data-dag-ticket'] === id)
  const details = (id) => definitions(find(row(id), (n) => n.type === 'details'))
  assert.deepEqual(details('A'), { 工作时长: '2:05', 排队时长: '0:03', 验收时长: '0:40', 尝试次数: '2' })
  assert.deepEqual(details('C'), { 工作时长: '0:09', 排队时长: '—', 验收时长: '—', 尝试次数: '1' })
  assert.equal(find(row('B'), (n) => n.type === 'details'), undefined)
  assert.equal(find(row('constructor'), (n) => n.type === 'details'), undefined)
})

test('the run overview and the plan review name the frozen integration mode', () => {
  const line = (root) => text(find(root, (n) => n.props['data-dag-integration'] !== undefined))
  // A run without the field (older hosts, default runs) is each with selection off.
  const board = boardFor(sample)
  assert.equal(line(board), '集成模式：each 每张完整验收（按文件选测试：关）')
  assert.ok(find(find(board, (n) => n.props['aria-label'] === '运行概况'), (n) => n.props['data-dag-integration'] !== undefined))
  const { root } = (() => {
    const { paint } = elapsedBoard(timingOf(), { integration: { mode: 'each', selectChecksByFiles: true } })
    return { root: paint() }
  })()
  assert.equal(line(root), '集成模式：each 每张完整验收（按文件选测试：开）')
  const selected = { ...reviewRun(), integration: { mode: 'end', selectChecksByFiles: false } }
  const review = loadHost([{ runs: [selected], selected }, selected.key]).renderSlot('sidebar.right.pane.tab', {
    sessionId: 'session-captain',
  })
  assert.equal(line(find(review, (n) => n.props['data-dag-review'] !== undefined)), '集成模式：A 先合并、最后测（按文件选测试：关）')
})

test('settings carry the integration mode and the file-selection switch, end and on by default', () => {
  const mode = (root) => find(root, (n) => n.props['aria-label'] === '集成模式')
  const select = (root) => find(root, (n) => n.props['aria-label'] === '按改动文件选验收命令')
  const plain = editorFor({}, catalog)
  assert.equal(mode(plain).props.value, 'end')
  assert.equal(select(plain).props.checked, true)
  // An explicit each / off in the profile still shows as each / off.
  const legacy = editorFor({ integrationMode: 'each', selectChecksByFiles: false }, catalog)
  assert.equal(mode(legacy).props.value, 'each')
  assert.equal(select(legacy).props.checked, false)
  // Every mode this build runs can be picked.
  const options = findAll(mode(plain), (n) => n.type === 'option')
  assert.deepEqual(options.map((o) => [o.props.value, Boolean(o.props.disabled)]), [
    ['each', false],
    ['end', false],
    ['worker', false],
    ['worker-end', false],
    ['train', false],
  ])
  const on = editorFor({ integrationMode: 'each', selectChecksByFiles: true }, catalog)
  assert.equal(select(on).props.checked, true)
  assert.equal(mode(editorFor({ integrationMode: 'bogus' }, catalog)).props.value, 'end')
})

test('an end-mode run overview shows the final check and its bisection while they run', () => {
  const final = (over) => find(blockOf(elapsedBoard(timingOf(), over).paint()), (n) => n.props['data-dag-final'] !== undefined)
  const integration = { mode: 'end', selectChecksByFiles: false }
  assert.equal(final({ integration }), undefined, 'nothing while no final check runs')
  const running = final({ integration, finalPhase: { stage: 'final', checkId: 'slow', index: 2, total: 3 } })
  assert.equal(running.props['data-dag-final'], 'final')
  assert.equal(text(running), '最终验收（全量） · slow 2/3')
  const bisect = final({ integration, finalPhase: { stage: 'bisect', checkId: 'slow', index: 1, total: 1, step: 2 } })
  assert.equal(bisect.props['data-dag-final'], 'bisect')
  assert.equal(text(bisect), '最终验收失败，二分定位出错工单 · 第 2 步 · slow 1/1')
  assert.equal(text(final({ integration, finalPhase: { stage: 'final' } })), '最终验收（全量）')
})

test('worker modes: a ticket row shows its worker-side checks running, failed or passed', () => {
  const sha = 'a'.repeat(40)
  const root = boardFor(
    [
      { id: 'R', status: 'SUBMITTED', attempt: 1, sourceSha: sha, livePhase: { stage: 'worker', checkId: 'slow', index: 1, total: 2 } },
      { id: 'F', status: 'RUNNING', attempt: 2, livePhase: { stage: 'agent' }, workerVerify: { sourceSha: sha, coveredTip: null, ok: false, failed: ['slow'] } },
      { id: 'N', status: 'NEEDS_ATTENTION', attempt: 3, sourceSha: sha, workerVerify: { sourceSha: sha, coveredTip: null, ok: false, failed: ['slow', 'fast'] } },
      { id: 'P', status: 'SUBMITTED', attempt: 1, sourceSha: sha, workerVerify: { sourceSha: sha, coveredTip: sha, ok: true, failed: [] } },
      // A newer commit than the failed one is not shown as failed; an integrated ticket shows nothing.
      { id: 'S', status: 'SUBMITTED', attempt: 2, sourceSha: 'b'.repeat(40), workerVerify: { sourceSha: sha, ok: false, failed: ['slow'] } },
      { id: 'I', status: 'INTEGRATED', attempt: 1, sourceSha: sha, workerVerify: { sourceSha: sha, ok: true, failed: [] } },
    ].map((t) => ({ dependsOn: [], ...t })), { listOpen: true },
  )
  const line = (id) => find(find(root, (n) => n.props['data-dag-ticket'] === id), (n) => n.props['data-dag-worker-verify'] !== undefined)
  assert.equal(line('R').props['data-dag-worker-verify'], 'running')
  assert.equal(text(line('R')), 'worker 侧验收中 · slow 1/2')
  assert.equal(line('F').props['data-dag-worker-verify'], 'failed')
  assert.equal(text(line('F')), 'worker 侧验收失败：slow')
  assert.equal(line('F').props.className, 'dtd-alert')
  assert.equal(text(line('N')), 'worker 侧验收失败：slow、fast')
  assert.equal(line('P').props['data-dag-worker-verify'], 'passed')
  assert.equal(text(line('P')), 'worker 侧验收已通过，等待集成')
  assert.equal(line('S'), undefined)
  assert.equal(line('I'), undefined)
  // The dependency map names the state too, and a running worker-side check counts as work.
  const node = find(root, (n) => n.props['data-dag-node'] === 'R')
  assert.equal(node.props['data-tone'], 'work')
  assert.match(node.props['aria-label'], /worker 侧验收中 · slow 1\/2/)
})

test('the settings offer the worker modes under their names', () => {
  const mode = find(editorFor({ integrationMode: 'worker-end' }, catalog), (n) => n.props['aria-label'] === '集成模式')
  assert.equal(mode.props.value, 'worker-end')
  const options = findAll(mode, (n) => n.type === 'option').map((o) => [o.props.value, text(o)])
  assert.deepEqual(options.slice(2, 4), [
    ['worker', 'E 验收在 worker 侧'],
    ['worker-end', 'A+E 验收在 worker 侧、最后全量'],
  ])
  const line = text(find(elapsedBoard(timingOf(), { integration: { mode: 'worker', selectChecksByFiles: true } }).paint(), (n) => n.props['data-dag-integration'] !== undefined))
  assert.equal(line, '集成模式：E 验收在 worker 侧（按文件选测试：开）')
})

test('train mode: the settings offer B with its train size, and the overview shows the train', () => {
  const editor = editorFor({ integrationMode: 'train', trainSize: 6 }, catalog)
  const mode = find(editor, (n) => n.props['aria-label'] === '集成模式')
  assert.equal(mode.props.value, 'train')
  assert.deepEqual(findAll(mode, (n) => n.type === 'option').map((o) => [o.props.value, text(o)]).at(-1), ['train', 'B 合并列车'])
  assert.equal(find(editor, (n) => n.props['aria-label'] === '合并列车长度').props.value, '6')
  // The size control only appears for train.
  assert.equal(find(editorFor({ integrationMode: 'each' }, catalog), (n) => n.props['aria-label'] === '合并列车长度'), undefined)
  const integration = { mode: 'train', selectChecksByFiles: false }
  const board = (over) => elapsedBoard(timingOf(), { integration, ...over }).paint()
  assert.equal(text(find(board({}), (n) => n.props['data-dag-integration'] !== undefined)), '集成模式：B 合并列车（按文件选测试：关）')
  const train = (phase) => find(blockOf(board({ trainPhase: phase })), (n) => n.props['data-dag-train'] !== undefined)
  assert.equal(train(null), undefined)
  const running = train({ size: 3, stage: 'train', checkId: 'slow', index: 1, total: 2 })
  assert.equal(running.props['data-dag-train'], 'train')
  assert.equal(text(running), '列车 3 张 · slow 1/2')
  const bisect = train({ size: 3, stage: 'train', checkId: 'slow', index: 1, total: 1, bisect: true, step: 1 })
  assert.equal(bisect.props['data-dag-train'], 'bisect')
  assert.equal(text(bisect), '列车 3 张 · 验收失败，列车内二分 第 1 步 · slow 1/1')
  assert.equal(text(train({ size: 2, stage: 'publish', index: 1, total: 2 })), '列车 2 张 · 逐张发布 1/2')
  assert.equal(text(train({ size: 2, stage: 'merge' })), '列车 2 张 · 依次合并')
})

test('preset editor displays, adds, reorders, validates, and saves fallback models', async () => {
  const value = {
    agents: {
      arch: {
        name: '架构',
        description: '接口设计',
        instructions: 'Design.',
        provider: 'acme',
        model: 'deep-2',
        reasoningEffort: 'high',
        fallbackModels: [
          { provider: 'acme', model: 'fast-1', reasoningEffort: '' },
        ],
        maxConcurrent: 0,
      },
    },
  }
  const row = find(editorFor(value, catalog), (n) => n.props['data-dag-preset'] === 'arch')
  assert.equal(text(row), '架构Deep 2 · High +1 备选')
  assert.equal(row.props.title, 'Deep 2 · High → Fast 1')

  // Seeds: the primary picker stays closed, the first fallback picker is open.
  const expanded = editorFor(value, catalog, 0, [false, '', true, ''])
  const fbModel = find(expanded, (n) => n.props.className === 'dtd-model-trigger' && n.props['aria-label'] === 'arch 的备选模型 1 的模型')
  assert.equal(fbModel.props['data-dag-model-value'], JSON.stringify(['acme', 'fast-1']))
  const fbRow = find(expanded, (n) => n.props['data-dag-fallback'] === 0)
  assert.equal(text(findAll(fbRow, (n) => n.props['data-dag-model-option'] !== undefined)[0]), '请选择模型…')
  assert.ok(find(expanded, (n) => n.type === 'button' && text(n) === '添加备选模型'))

  // Saving an empty fallback model row is rejected with a clear message; valid rows persist.
  const badDraft = {
    maxWorkers: '16',
    requireApproval: true,
    trackerWriteback: 'off',
    reviewOnComplete: false,
    integrationMode: 'end',
    selectChecksByFiles: true,
    trainSize: '4',
    checkTimeoutMs: '120000',
    rules: [],
    agents: [
      {
        id: 'arch',
        name: '架构',
        description: '接口设计',
        instructions: 'Design.',
        provider: 'acme',
        model: 'deep-2',
        reasoningEffort: 'high',
        fallbackModels: [{ provider: '', model: '', reasoningEffort: '' }],
        maxConcurrent: '0',
      },
    ],
  }
  const cfg = { status: 'ready', revision: 5, writable: true, value }
  const badBase = structuredClone(badDraft)
  badBase.agents[0].fallbackModels = []
  const badHost = loadHost([cfg, { revision: 5, base: badBase, draft: badDraft }, null, false, catalog, 0], {
    config: cfg,
  })
  const badForm = find(badHost.renderSlot('plugins.bundle.config', {}), (n) => n.type === 'form')
  await badForm.props.onSubmit({ preventDefault() {} })
  assert.equal(badHost.saved.length, 0)
  assert.ok(badHost.sets.some((s) => s?.error && /备选模型尚未选择模型/.test(s.text)))

  const goodDraft = structuredClone(badDraft)
  goodDraft.agents[0].fallbackModels = [{ provider: 'acme', model: 'fast-1', reasoningEffort: '' }]
  const goodHost = loadHost([cfg, { revision: 5, base: badBase, draft: goodDraft }, null, false, catalog, 0], {
    config: cfg,
  })
  const goodForm = find(goodHost.renderSlot('plugins.bundle.config', {}), (n) => n.type === 'form')
  await goodForm.props.onSubmit({ preventDefault() {} })
  assert.equal(goodHost.saved.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(goodHost.saved[0][0][0].value.arch.fallbackModels)), [
    { provider: 'acme', model: 'fast-1', reasoningEffort: '' },
  ])
})

test('removing the picked preset drops only that one, and a pick past the end falls back to the last', () => {
  const value = {
    agents: {
      a: { name: 'A', instructions: 'a', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
      b: { name: 'B', instructions: 'b', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
      c: { name: 'C', instructions: 'c', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
    },
  }
  const cfg = { status: 'ready', revision: 1, writable: true, value }
  const detail = (page) => find(page, (n) => n.props['data-dag-preset-detail'] !== undefined)
  const host = loadHost([cfg, null, null, false, catalog, 1], { config: cfg })
  const shown = detail(host.renderSlot('plugins.bundle.config', {}))
  assert.equal(shown.props['data-dag-preset-detail'], 'b')
  find(shown, (n) => n.type === 'button' && text(n) === '移除').props.onClick()
  // Hook 1 is the edit draft (after AgentsPage hook 0).
  const edit = host.indexed.find(([at]) => at === 1)[1](null)
  assert.deepEqual([...edit.draft.agents].map((a) => a.id), ['a', 'c'])

  const past = loadHost([cfg, edit, null, false, catalog, 2], { config: cfg }).renderSlot('plugins.bundle.config', {})
  assert.equal(detail(past).props['data-dag-preset-detail'], 'c')
  const bar = find(past, (n) => n.props.className === 'dtd-savebar')
  assert.match(text(bar), /有未保存的修改.*丢弃修改.*保存配置/)
})

test('a read-only profile can be browsed preset by preset but not edited', () => {
  const cfg = { status: 'ready', revision: 1, writable: false, value: { agents: { a: { instructions: 'a' }, b: { instructions: 'b' } } } }
  const host = loadHost([cfg, null, null, false, catalog, 0], { config: cfg })
  const page = host.renderSlot('plugins.bundle.config', {})
  for (const locked of findAll(page, (n) => n.type === 'fieldset'))
    assert.equal(find(locked, (n) => n.props['data-dag-preset'] !== undefined), undefined, 'the list sits outside disabled fieldsets')
  find(page, (n) => n.props['data-dag-preset'] === 'b').props.onClick()
  assert.deepEqual(host.indexed.filter(([at]) => at === 5).at(-1), [5, 1])
  assert.equal(find(page, (n) => n.props['data-dag-preset-detail'] === 'a').props.disabled, true)
  assert.equal(find(page, (n) => n.type === 'button' && text(n) === '添加 Agent 模板').props.disabled, true)
})

test('stepper buttons move a limit by one, and fallback arrows reorder', () => {
  const value = { maxWorkers: 32, agents: { arch: { instructions: 'x', maxConcurrent: 0, fallbackModels: [
    { provider: 'acme', model: 'fast-1' }, { provider: 'acme', model: 'deep-2' }] } } }
  const cfg = { status: 'ready', revision: 1, writable: true, value }
  const host = loadHost([cfg, null, null, false, catalog, 0], { config: cfg })
  const page = host.renderSlot('plugins.bundle.config', {})
  const press = (label) => {
    host.indexed.length = 0
    find(page, (n) => n.props['aria-label'] === label).props.onClick()
    return host.indexed.findLast(([at]) => at === 1)[1](null).draft
  }
  const cap = 'arch 的每个会话该模板最大并发 Worker 数量'
  assert.equal(press('增加' + cap).agents[0].maxConcurrent, '1')
  assert.equal(find(page, (n) => n.props['aria-label'] === '减少' + cap).props.disabled, true)
  assert.equal(press('减少每个会话最大并发 Worker 数量').maxWorkers, '31')
  assert.equal(find(page, (n) => n.props['aria-label'] === '增加每个会话最大并发 Worker 数量').props.disabled, true)
  for (const label of ['上移备选模型 2', '下移备选模型 1'])
    assert.deepEqual([...press(label).agents[0].fallbackModels].map((f) => f.model), ['deep-2', 'fast-1'])
})

test('collaboration filters and deduplicates persisted questions, including delivery state', () => {
  const sender = { kind: 'ticket', ticketId: 'A', attempt: 1 }
  const recipient = { kind: 'ticket', ticketId: 'B', attempt: 2 }
  const ask = { id: 'ask', sender, recipient, status: 'pending', createdAt: 1000, question: '<b>待确认</b>' }
  const reply = { ...ask, id: 'reply', status: 'answered', answer: '已记下', deliveries: [{phase:'reply',status:'pending'}] }
  const stale = { ...ask, id: 'stale', status: 'closed', question: '旧问题' }
  const tickets = [{ id: 'A', status: 'RUNNING', attempt: 1, mailbox: [ask, reply, stale] },
    { id: 'B', status: 'RUNNING', attempt: 2, mailbox: [ask, reply, stale] }]
  const { root, host } = boardHost(tickets, { page: 'collaboration', threadId: 'ask', memberKey: JSON.stringify(['B', 2]), width: 440 })
  assert.equal(findAll(root, (n) => n.props?.['data-dag-collab-thread']).length, 3)
  assert.match(text(root), /等.*02回复/)
  assert.ok(find(root, (n) => n.props['data-dag-collab-map'] === 3))
  assert.ok(text(root).includes('<b>待确认</b>'))
  assert.equal(host.posts.length, 0)
  const jump = find(root, (n) => n.type === 'button' && text(n) === '查看工单 B')
  jump.props.onClick()
  assert.ok(host.sets.some(s=>typeof s==='function'))
  assert.ok(find(root, n=>n.props['aria-label']==='依赖图'))
  assert.ok(find(root, n=>n.props['aria-label']==='成员收发记录'))
  assert.equal(findAll(root,n=>n.props['aria-label']==='运行视图').length,0)
  assert.equal(findAll(root,n=>n.props['data-dag-route']).length,1)
  assert.match(text(root), /已回复 · 待送达.*已记下/)
  assert.match(text(root), /未回复.*执行已结束/)
})

test('collaboration separates captain questions and plugin verification evidence', () => {
  const source = { kind: 'ticket', ticketId: 'A', attempt: 2 }
  const toCaptain = { id: 'to-captain', sender: source, recipient: {kind:'captain'}, status:'pending', question:'请确认接口' }
  const toPeer = { ...toCaptain, id: 'to-peer', recipient: {kind:'ticket', ticketId:'B', attempt:1}, question:'请确认字段' }
  const old = { ...toCaptain, id: 'closed', status: 'closed', question: '上一次' }
  const tickets = [{id:'A', status:'RUNNING', attempt:2, mailbox:[toCaptain,toPeer,old]}, {id:'B',status:'RUNNING',attempt:1,mailbox:[toPeer]}]
  const board = boardFor(tickets, { page:'collaboration', memberKey:'captain', verificationActivity:[
    {id:'3', kind:'check_repassed', ticketId:'A', attempt:2, checkId:'check-api', stage:'lane'},
    {id:'2', kind:'repair_submitted', ticketId:'A', sha:'abcdef1234567890'},
    {id:'1', kind:'final_failed', repairTicket:'A'},
  ] })
  assert.equal(findAll(board,n => n.props?.['data-dag-collab-thread']).length, 2)
  assert.match(text(board), /等队长回复/)
  assert.match(text(board), /请确认接口/)
  assert.doesNotMatch(text(find(board,n=>n.props['aria-label']==='成员收发记录')), /请确认字段/)
  assert.match(text(board), /上一次/)
  assert.doesNotMatch(text(board), /验收记录|复验通过|abcdef1234|最终验收失败/)
})

test('run diagnosis names the check and only links to its root, without modifying the run', () => {
  const {root,host} = boardHost([{id:'B',status:'NEEDS_ATTENTION',attempt:2},{id:'C',status:'PENDING',dependsOn:['B']}],{
    runDiagnosis:{kind:'blocked',roots:[{id:'B',attempt:2,checkId:'paging-e2e',affected:['C']}]},
  })
  const card=find(root,n=>n.props?.['data-dag-diagnosis']==='blocked')
  assert.match(text(card),/验收卡住整轮.*paging-e2e.*1 张工单在等待/)
  find(card,n=>n.type==='button'&&n.props['aria-label']==='定位工单 B').props.onClick()
  assert.ok(host.sets.some(s=>typeof s==='function'))
  assert.equal(host.posts.length,0)
})

test('agent history keeps a closed attempt reply and no answered arrows', () => {
  const sender = {kind:'ticket',ticketId:'A',attempt:1}
  const recipient = {kind:'ticket',ticketId:'B',attempt:1}
  const base = {sender,recipient,status:'closed',question:'格式？'}
  const delivered = {...base,id:'done',answer:'provider/model',answeredAt:5000,deliveries:[{phase:'reply',status:'delivered'}]}
  const dropped = {...base,id:'drop',answer:'未收到的答复',answeredAt:4000,deliveries:[{phase:'reply',status:'dropped'}]}
  const notAnswered = {...base,id:'closed-no-answer'}
  const tickets = [{id:'A',attempt:1,status:'INTEGRATED',mailbox:[delivered,dropped,notAnswered]},
    {id:'B',attempt:1,status:'INTEGRATED',mailbox:[delivered,dropped,notAnswered]}]
  const board = boardFor(tickets,{page:'collaboration',memberKey:JSON.stringify(['B',1])})
  const row = find(board,n=>n.props['data-dag-collab-thread']==='done')
  assert.match(text(row),/已回复 · 已送达.*执行已结束.*回复 · .*02 → .*01.*provider\/model/)
  assert.match(text(find(board,n=>n.props['data-dag-collab-thread']==='drop')),/已回复 · 未送达/)
  assert.equal(findAll(board,n=>n.props?.['data-dag-collab-thread']).length,3)
  const history = board
  assert.match(text(find(history,n=>n.props['data-dag-collab-thread']==='closed-no-answer')),/未回复.*执行已结束/)
})

test('reply removes the same running edge and stays in the member record', () => {
  const sender={kind:'ticket',ticketId:'A',attempt:1}
  const recipient={kind:'ticket',ticketId:'B',attempt:1}
  const pending={id:'ab',sender,recipient,status:'pending',question:'格式？'}
  const toRun=t=>[{id:'A',status:'RUNNING',attempt:1,mailbox:[t]},{id:'B',status:'RUNNING',attempt:1,mailbox:[t]}]
  const opts={page:'collaboration',memberKey:JSON.stringify(['B',1]),width:440}
  assert.ok(find(boardFor(toRun(pending),opts),n=>n.props['data-dag-route']==='ab'))
  const answered={...pending,status:'answered',answer:'provider/model',deliveries:[{phase:'reply',status:'delivered'}]}
  const result=boardFor(toRun(answered),opts)
  assert.ok(find(result,n=>n.props['data-dag-collab-map']===3))
  assert.equal(findAll(result,n=>n.props['data-dag-route']).length,0)
  assert.match(text(find(result,n=>n.props['data-dag-collab-thread']==='ab')),/已回复 · 已送达.*provider\/model/)
})

test('the collaboration map stays after every worker stops or finishes', () => {
  const sender={kind:'ticket',ticketId:'A',attempt:1}
  const recipient={kind:'ticket',ticketId:'B',attempt:1}
  const old={id:'old',sender,recipient,status:'closed',question:'格式？',answer:'provider/model'}
  for (const status of ['NEEDS_ATTENTION','INTEGRATED']) {
    const tickets=[
      {id:'A',status,attempt:2,mailbox:[old]},
      {id:'B',status,attempt:1,mailbox:[old]},
      {id:'C',status:'PENDING',attempt:0,mailbox:[]},
    ]
    const board=boardFor(tickets,{page:'collaboration',width:440,memberKey:JSON.stringify(['A',1])})
    assert.ok(find(board,n=>n.props['data-dag-collab-map']===3))
    assert.ok(find(board,n=>n.props['data-dag-collab-member']===JSON.stringify(['A',2]) && n.props['data-inactive']))
    assert.equal(findAll(board,n=>n.props?.['data-dag-route']).length,0)
    assert.match(text(find(board,n=>n.props['data-dag-collab-thread']==='old')),/已回复.*provider\/model/)
  }
})

test('collaboration shows just the graph until a node is selected, then only one member', () => {
  const A={kind:'ticket',ticketId:'A',attempt:1}
  const B={kind:'ticket',ticketId:'B',attempt:1}
  const ask={id:'a-only',sender:A,recipient:{kind:'captain'},status:'closed',question:'A 向队长'}
  const reply={id:'b-only',sender:B,recipient:{kind:'captain'},status:'closed',question:'B 向队长',answer:'答复 B'}
  const tickets=[{id:'A',status:'INTEGRATED',attempt:1,mailbox:[ask]},{id:'B',status:'INTEGRATED',attempt:1,mailbox:[reply]}]
  const opts={page:'collaboration',width:440}
  const {root,host}=boardHost(tickets,opts)
  const node=find(root,n=>n.props['data-dag-collab-member']===JSON.stringify(['A',1]))
  assert.equal(findAll(root,n=>n.props['data-dag-agent-history']).length,0)
  assert.doesNotMatch(text(find(root,n=>n.props['aria-label']==='团队协作')),/Agent 列表|A 向队长|B 向队长/)
  node.props.onClick()
  const toggle=host.sets.findLast(s=>typeof s==='function')
  assert.equal(toggle(''),JSON.stringify(['A',1]))
  assert.equal(toggle(JSON.stringify(['A',1])),'')
  const next=boardFor(tickets,{...opts,memberKey:JSON.stringify(['B',1])})
  assert.equal(findAll(next,n=>n.props['data-dag-agent-history']).length,1)
  const card=find(next,n=>n.props['aria-label']==='成员收发记录')
  assert.match(text(card),/B 向队长.*答复 B/)
  assert.doesNotMatch(text(card),/A 向队长/)
  // A narrow pane keeps the graph; no member dropdown replaces it.
  const narrow=boardFor(tickets,{...opts,width:280})
  assert.ok(find(narrow,n=>n.props['data-dag-collab-map']===3&&n.props['data-layout']==='grid'))
  assert.equal(findAll(narrow,n=>n.type==='select'&&n.props['aria-label']==='选择成员').length,0)
  assert.equal(findAll(narrow,n=>n.props['data-dag-agent-history']).length,0)
})

test('a failed validation event without a confirmed run blockage stays out of progress and collaboration', () => {
  const board=boardFor([{id:'A',status:'RUNNING',attempt:1},{id:'B',status:'NEEDS_ATTENTION',attempt:1}],
    {page:'collaboration',width:440,verificationActivity:[{id:'1',kind:'check_failed',checkId:'smoke',ticketId:'B'}]})
  assert.equal(findAll(board,n=>n.props['aria-label']==='整轮验收受阻').length,0)
  assert.doesNotMatch(text(board),/验收记录/)
})

test('the top warning keeps every root reachable when a failed check and another blocker coexist', () => {
  const { root, host } = boardHost([
    { id: 'A', title: '接口整合', status: 'NEEDS_ATTENTION', attempt: 1 },
    { id: 'B', title: '上游资源', status: 'CANCELLED', attempt: 1 },
    { id: 'C', status: 'PENDING', dependsOn: ['A', 'B'] },
  ], { runDiagnosis: {kind:'blocked', roots:[
    { id:'B', status:'CANCELLED', affected:['C'] },
    { id:'A', status:'NEEDS_ATTENTION', checkId:'smoke', affected:['C'] },
  ]} })
  const alert = find(root, n => n.props['aria-label'] === '整轮验收受阻')
  assert.match(text(alert), /接口整合.*smoke.*1 张工单在等待/)
  assert.match(text(alert), /另有 1 个阻塞原因.*上游资源.*已取消/)
  const other = find(alert, n => n.props['aria-label'] === '定位工单 B')
  other.props.onClick()
  assert.equal(host.sets.findLast(s => typeof s === 'function')(null).id, 'B')
  assert.equal(host.posts.length, 0)
})

// The model catalog read behind the config page and the plan review: it times
// out, says so in Chinese with a retry button, and the retry reads again.
// Named apart from the setImmediate `flush` used by the plan-review lock tests.
const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const catalogResponse = (body) => ({ ok: true, status: 200, json: async () => body })
const presetConfig = {
  status: 'ready',
  revision: 1,
  writable: true,
  value: { agents: { docs: { instructions: 'Docs.', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 } } },
}
// AgentsPage state, then Editor: edit, notice, busy, model catalog, picked preset.
const configSeeds = (state) => [presetConfig, null, null, false, state, 0]

test('config page gives up on a model catalog read that never answers and shows a retry button', async () => {
  const host = loadHost([], { config: presetConfig })
  host.renderSlot('plugins.bundle.config', {})
  assert.deepEqual(host.urls, ['api/agent-teams.models'])
  const limit = host.pending().filter((t) => t.ms >= 10000 && t.ms <= 15000)
  assert.equal(limit.length, 1, 'one 10-15 second limit on the read')
  host.fire(limit[0])
  assert.deepEqual(JSON.parse(JSON.stringify(host.sets.at(-1))), { error: true, timeout: true })

  const page = loadHost(configSeeds({ error: true, timeout: true }), { config: presetConfig }).renderSlot(
    'plugins.bundle.config',
    {},
  )
  const alert = find(page, (n) => n.props.className === 'dtd-alert' && /读取超时/.test(text(n)))
  assert.ok(alert, 'a timeout is named as one')
  assert.ok(find(alert, (n) => n.type === 'button' && text(n) === '重试'))
})

test('retry on the config page asks for the catalog again and shows the models that come back', async () => {
  let reads = 0
  const host = loadHost(configSeeds({ error: true }), {
    config: presetConfig,
    respond: () => (++reads === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(catalogResponse(catalog))),
  })
  const page = host.renderSlot('plugins.bundle.config', {})
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(host.sets.at(-1))), { error: true }, 'the first read failed')
  const alert = find(page, (n) => n.props.className === 'dtd-alert' && /模型列表暂不可用/.test(text(n)))
  const retry = find(alert, (n) => n.type === 'button' && text(n) === '重试')
  retry.props.onClick()
  assert.equal(host.urls.length, 2, 'the retry reads the catalog again')
  assert.equal(host.sets.at(-1), null, 'and shows the loading state while it waits')
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(host.sets.at(-1))), catalog)
})

test('a catalog read left behind by a timeout, a retry or leaving the page cannot overwrite newer state', async () => {
  const late = []
  const host = loadHost(configSeeds(null), {
    config: presetConfig,
    respond: () => new Promise((resolve) => late.push(resolve)),
  })
  host.renderSlot('plugins.bundle.config', {})
  const timer = host.pending().find((t) => t.ms >= 10000 && t.ms <= 15000)
  host.fire(timer)
  const setsAfterTimeout = host.sets.length
  late[0](catalogResponse(catalog))
  await flushMicrotasks()
  assert.equal(host.sets.length, setsAfterTimeout, 'the answer that arrives after the timeout is dropped')

  const gone = loadHost(configSeeds(null), {
    config: presetConfig,
    respond: () => new Promise((resolve) => late.push(resolve)),
  })
  gone.renderSlot('plugins.bundle.config', {})
  for (const cleanup of gone.cleanups) cleanup()
  const before = gone.sets.length
  late.at(-1)(catalogResponse(catalog))
  await flushMicrotasks()
  assert.equal(gone.sets.length, before, 'nothing is set after the page is left')

  // A read the user retried past is dropped; only the newest answer is shown.
  const reads = []
  const retried = loadHost(configSeeds({ error: true }), {
    config: presetConfig,
    respond: () => new Promise((resolve) => reads.push(resolve)),
  })
  const page = retried.renderSlot('plugins.bundle.config', {})
  find(page, (n) => n.type === 'button' && text(n) === '重试').props.onClick()
  assert.equal(reads.length, 2)
  const older = { providers: [], failures: ['old'] }
  reads[0](catalogResponse(older))
  await flushMicrotasks()
  assert.ok(!retried.sets.some((s) => s?.failures?.[0] === 'old'), 'the superseded read is ignored')
  reads[1](catalogResponse(catalog))
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(retried.sets.at(-1))), catalog)
})

test('plan review shows the same retry button when the model catalog is unavailable', () => {
  const selected = reviewRun()
  const seeds = changedPlanSeeds(selected, { pinned: selected.revision, pinnedIds: selected.tickets.map((t) => t.id) })
  seeds[6] = { error: true, timeout: true }
  const host = loadHost(seeds)
  const pane = host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
  const review = find(pane, (n) => n.props['data-dag-review'] !== undefined)
  const alert = find(review, (n) => n.props.className === 'dtd-alert' && /模型列表读取超时/.test(text(n)))
  assert.ok(alert)
  const retry = find(alert, (n) => n.type === 'button' && text(n) === '重试')
  const before = host.urls.filter((u) => u === 'api/agent-teams.models').length
  retry.props.onClick()
  assert.equal(host.urls.filter((u) => u === 'api/agent-teams.models').length, before + 1)
})

function renderCandidate(selected) {
  return loadHost([{ runs: [selected], selected }, selected.key])
    .renderSlot('sidebar.right.pane.tab', { sessionId: selected.parentId })
}

test('approval separates referenced commands, verifier slots and manual sign-off from spare check definitions', () => {
  const selected = { ...reviewRun(), hostMaxWorkers: 2, maxWorkers: 4, reviewGate: true,
    checks: { spare: [['unused']] } }
  selected.presets.push({ id: 'verifier', name: '验收员', maxConcurrent: 1 })
  selected.tickets = selected.tickets.map((t, i) => i < 2 ? t :
    { ...t, agent: 'verifier', finalVerifier: true, dependsOn: ['C'] })
  const line = () => text(find(renderCandidate(selected), n => n.props['data-dag-plan-summary'] !== undefined))
  assert.match(line(), /实现 2 票 → 最终验收 3 人（最多并发 1）｜自动命令 0 条（未配置）｜需人工签收/)
  assert.doesNotMatch(text(renderCandidate(selected)), /累计回归检查/)
  selected.presets.at(-1).maxConcurrent = 0
  selected.checks.unit = [['node', 'tests/a'], ['node', 'tests/b']]
  for (const t of selected.tickets.slice(0, 2)) t.verify = ['unit']
  assert.match(line(), /最多并发 2.*自动命令 2 条/)
  selected.maxWorkers = 1
  assert.match(line(), /最多并发 1/)
  selected.tickets = selected.tickets.slice(0, 2)
  selected.reviewGate = false
  selected.finalVerification = { state: 'skipped', reason: '用户指定不验收' }
  assert.match(line(), /跳过独立验收：用户指定不验收.*无需人工签收/)
})

test('only a whole-run verifier block gets a warning, linked to its candidate, evidence and next action', () => {
  const tip = 'f'.repeat(40)
  const product = { id: 'A', status: 'INTEGRATED', dependsOn: [], attempt: 1 }
  const verifier = { id: 'V', status: 'NEEDS_ATTENTION', finalVerifier: true, dependsOn: ['A'], attempt: 1 }
  const selected = { ...reviewRun(), mode: 'active', total: 2, tickets: [product, verifier],
    counts: { INTEGRATED: 1, NEEDS_ATTENTION: 1 }, verifiedSha: tip,
    runDiagnosis: { kind: 'blocked', roots: [{ id: 'V', status: 'NEEDS_ATTENTION' }] } }
  const alert = run => find(renderCandidate(run), n => n.props['data-dag-verification-block'])
  const result = (state, verdict, evidence) => ({
    state, tipSha: tip, ids: ['V'], receipts: [{ ticketId: 'V', attempt: 1, candidateSha: tip, verdict,
      results: [{ criterion: '桌面测试', status: verdict, evidence }] }],
  })
  selected.finalVerification = result('not_run', 'NOT_RUN', '缺少 Windows 环境')
  const block = alert(selected)
  assert.match(text(block), /待验证.*ffffffffffff.*缺少 Windows 环境.*dag_retry/)
  assert.ok(find(block, n => n.props['aria-label'] === '定位工单 V'))
  const pane = renderCandidate(selected)
  assert.equal(find(pane, n => n.props['data-dag-diagnosis']), undefined)
  assert.equal(find(pane, n => n.props['data-dag-supersede'] !== undefined), undefined)
  assert.equal(find(pane, n => n.props['data-dag-step'] === 'publish'), undefined)
  assert.match(text(find(pane, n => n.props['data-dag-receipt'])), /桌面测试：缺少 Windows 环境/)
  selected.finalVerification = result('failed', 'FAIL', '窗口未显示')
  assert.match(text(alert(selected)), /最终验收失败.*窗口未显示.*dag_add/)
  assert.equal(alert({ ...selected, verifiedSha: 'b'.repeat(40) }), undefined)
  assert.equal(alert({ ...selected, tickets: [...selected.tickets, { ...product, id: 'repair', status: 'PENDING' }] }), undefined)
  assert.equal(alert({ ...selected, tickets: [...selected.tickets, { ...verifier, id: 'V2', status: 'RUNNING' }] }), undefined)
  const passed = { ...selected, tickets: [product, { ...verifier, status: 'INTEGRATED' }],
    complete: true, runDiagnosis: null, counts: { INTEGRATED: 2 }, integrationRef: 'refs/heads/integration/team',
    finalVerification: result('passed', 'PASS', '已观察到窗口') }
  assert.equal(alert(passed), undefined)
  assert.match(text(renderCandidate(passed)), /已集成 1.*已验收 1/)
  const stale = renderCandidate({ ...passed, complete: false, verifiedSha: 'b'.repeat(40) })
  assert.doesNotMatch(text(stale), /已验收 1|验收完成|已观察到窗口|git merge/)
  assert.equal(find(stale, n => n.type === 'progress').props.value, 1)
  assert.match(text(renderCandidate(passed)), new RegExp('git merge --ff-only ' + tip))
  assert.doesNotMatch(text(renderCandidate({ ...passed, halted: true })), /git merge|已完成/)
})

test('replacement receipts count as resolved without claiming cancellation or extra integrated commits', () => {
  const selected = { ...reviewRun(), mode: 'active', total: 3, complete: true,
    counts: { CANCELLED: 0, SUPERSEDED: 2, INTEGRATED: 1 },
    tickets: ['A','B','C'].map(id => ({ id, status: id === 'C' ? 'INTEGRATED' : 'CANCELLED', dependsOn: [] })),
    supersessions: { A: { replacementId: 'C', reason: '包含 A' }, B: { replacementId: 'C', reason: '包含 B' } } }
  const root = renderCandidate(selected)
  assert.match(text(root), /已集成 1.*已替代 2/)
  assert.doesNotMatch(text(root), /已取消/)
  assert.equal(find(root, n => n.type === 'progress').props.value, 3)
  assert.equal(find(root, n => n.props['data-dag-node'] === 'A').props['data-tone'], 'superseded')
  assert.match(text(root), /替代工单：C · 包含 A/)
})

// 03-board: the three failure states and the worker's declared outcome.
const failedReport = (over = {}) => ({ version: 1, runId: 'hello-01', ticketId: 'V', attempt: 1, childId: 'child-v',
  sourceSha: null, outcome: 'failed', reason: '登录页 500，验收用例 3/5 失败', truncated: false,
  text: '## 总结\n| 项 | 结果 |\n| --- | --- |\n| 登录 | 失败 |\nDAG-Outcome: failed', structured: null, ...over })

test('rejected, blocked and execution errors each get their own label, colour, glyph and legend entry', () => {
  const root = boardFor([
    { id: 'A', status: 'INTEGRATED' },
    { id: 'V', status: 'REJECTED', attempt: 1 },
    { id: 'H', status: 'BLOCKED', attempt: 1 },
    { id: 'X', status: 'NEEDS_ATTENTION', attempt: 1 },
  ], { listOpen: true })
  const node = (id) => find(root, (n) => n.props['data-dag-node'] === id)
  const glyph = (id) => find(node(id), (n) => n.props.className === 'dtd-status')
  assert.deepEqual(
    ['V', 'H', 'X'].map((id) => [node(id).props['data-tone'], glyph(id).props['data-dag-glyph']]),
    [['rejected', 'rejected'], ['held', 'held'], ['blocked', 'blocked']],
  )
  assert.equal(new Set(['V', 'H', 'X'].map((id) => find(glyph(id), (n) => n.type === 'path').props.d)).size, 3)
  const badge = (id) => text(find(find(root, (n) => n.props['data-dag-ticket'] === id), (n) => /dtd-badge/.test(n.props.className ?? '')))
  assert.deepEqual(['V', 'H', 'X'].map(badge), ['验收未通过', '已受阻', '执行异常'])
  const legend = find(root, (n) => n.props['data-dag-legend'] !== undefined)
  assert.deepEqual(legend.children.map((entry) => text(entry)), ['已集成 1', '进行中 0', '等待 0', '验收未通过 1', '已受阻 1', '执行异常 1'])
  const bar = find(root, (n) => n.props['data-dag-bar'] !== undefined)
  assert.deepEqual(findAll(bar, (n) => n.props['data-dag-segment'] !== undefined).map((s) => s.props['data-dag-segment']),
    ['done', 'rejected', 'held', 'blocked'])
  assert.match(text(root), /运行中 · 有待处理工单/)
  for (const selector of ['.dtd-badge.rejected', '.dtd-badge.held', '.dtd-status[data-tone=rejected]', '.dtd-status[data-tone=held]'])
    assert.ok(cssFor(root, selector).length > 0, selector)
})

test('a failed ticket shows its declared outcome and reason on the row, node and detail, with the full report folded', () => {
  const root = boardFor([
    { id: 'A', status: 'INTEGRATED' },
    { id: 'V', title: '验收', agent: 'verifier', status: 'REJECTED', attempt: 1, childId: 'child-v', dependsOn: ['A'],
      message: 'Worker declared failed', workerOutcome: 'failed', workerReport: failedReport() },
  ], { listOpen: true })
  const row = find(root, (n) => n.props['data-dag-ticket'] === 'V')
  const note = find(row, (n) => n.props['data-dag-outcome'] === 'failed')
  assert.equal(note.props.className, 'dtd-alert')
  assert.equal(text(note), '成员声明：验收未通过 (failed) · 原因：登录页 500，验收用例 3/5 失败')
  const full = find(row, (n) => n.props['data-dag-report-full'] === 'V')
  assert.equal(full.type, 'details')
  assert.match(text(full), /完整报告[\s\S]*DAG-Outcome: failed/)
  const nodeReason = find(root, (n) => n.props['data-dag-node-reason'] === 'V')
  assert.equal(text(nodeReason), '验收未通过 · 登录页 500，验收用例 3/5 失败')
  assert.match(find(root, (n) => n.props['data-dag-node'] === 'V').props['aria-label'], /验收未通过.*原因：登录页 500/)
  const detail = find(root, (n) => n.props['data-dag-detail'] !== undefined)
  assert.equal(detail.props['data-dag-detail'], 'V', 'a rejected ticket is the most urgent one')
  assert.match(text(detail), /成员声明：验收未通过 \(failed\) · 原因：登录页 500/)
  assert.match(text(detail), /本次结束报告 · 第 1 次尝试 · 验收未通过 \(failed\)/)
  assert.match(text(detail), /提交 未提交/)
})

test('a blocked ticket without an agent keeps its reason on the node, and an integrated no_changes report reads as a summary', () => {
  const root = boardFor([
    { id: 'H', status: 'BLOCKED', attempt: 1, childId: 'c', workerReport: failedReport({ ticketId: 'H', outcome: 'blocked', reason: '缺少测试账号' }) },
    { id: 'R', status: 'INTEGRATED', attempt: 1, childId: 'r', workerReport: failedReport({ ticketId: 'R', outcome: 'no_changes', reason: null,
      structured: { summary: '只读核对完成' } }) },
  ], { listOpen: true })
  assert.equal(text(find(root, (n) => n.props['data-dag-node-reason'] === 'H')), '缺少测试账号')
  const rowNote = (id) => find(find(root, (n) => n.props['data-dag-ticket'] === id), (n) => n.props['data-dag-outcome'] !== undefined)
  assert.equal(text(rowNote('H')), '成员声明：受阻 (blocked) · 原因：缺少测试账号')
  assert.equal(rowNote('R').props.className, 'dtd-hint')
  assert.equal(text(rowNote('R')), '成员声明：无需改动 (no_changes) · 摘要：只读核对完成')
  assert.equal(find(root, (n) => n.props['data-dag-node-reason'] === 'R'), undefined)
})

test('legacy snapshots without outcomes still render: old reports, plain needs-attention messages and unknown statuses', () => {
  const legacyReport = { version: 1, runId: 'hello-01', ticketId: 'X', attempt: 1, childId: 'x', sourceSha: 'abc123',
    text: 'old free-form report', structured: null, truncated: false }
  const root = boardFor([
    { id: 'X', agent: 'implementer', status: 'NEEDS_ATTENTION', attempt: 1, childId: 'x', sourceSha: 'abc123',
      message: 'Ticket must have a clean worktree and a new commit', workerReport: legacyReport },
    { id: 'O', status: 'SOMETHING_OLD', attempt: 1 },
  ], { listOpen: true })
  const row = find(root, (n) => n.props['data-dag-ticket'] === 'X')
  assert.match(text(row), /执行异常/)
  assert.match(text(row), /Ticket must have a clean worktree and a new commit/)
  assert.equal(find(row, (n) => n.props['data-dag-outcome'] !== undefined), undefined, 'no declaration, no outcome line')
  assert.equal(text(find(root, (n) => n.props['data-dag-node-reason'] === 'X')),
    '执行异常 · Ticket must have a clean worktree and a new commit')
  assert.match(text(find(root, (n) => n.props['data-dag-detail'] !== undefined)), /本次提交报告 · 第 1 次尝试[\s\S]*提交 abc123/)
  assert.match(text(find(root, (n) => n.props['data-dag-ticket'] === 'O')), /SOMETHING_OLD/)
})

// 04-plan-review-and-board-ui: dynamic read-only preview and REJECTED/BLOCKED supersession.
function readOnlyPlan() {
  const presets = ['reviewer', 'auditor', 'explorer', 'implementer'].map((id) =>
    ({ id, name: id, description: '', provider: 'acme', model: 'deep-2', reasoningEffort: '' }))
  const ticket = (id, agent, over = {}) => ({ id, title: id, status: 'PENDING', dependsOn: [], attempt: 0, agent,
    route: { provider: 'acme', model: 'deep-2', reasoningEffort: '' }, ...over })
  return { ...reviewRun(), presets, total: 5, counts: { PENDING: 5 }, tickets: [
    ticket('R', 'reviewer'),
    ticket('Q', 'auditor', { kind: 'audit', kindInferred: true, produces: ['report.md'] }),
    ticket('X', 'explorer', { kind: 'explore' }),
    ticket('I', 'implementer', { kind: 'review', kindInferred: false }),
    ticket('F', 'reviewer', { files: ['src/a.mjs'] }),
  ] }
}
function renderPlan(selected, owners = null, clones = []) {
  const host = loadHost([{ runs: [selected], selected }, selected.key, '', null, owners, null, catalog, false, '', false,
    new Set(), null, null, null, selected.revision, selected.tickets.map((t) => t.id), new Set(), new Map(), '', clones])
  return host.renderSlot('sidebar.right.pane.tab', { sessionId: 'session-captain' })
}
const kindBadge = (pane, id) => {
  const meta = find(find(pane, (n) => n.props['data-dag-ticket-route'] === id), (n) => n.props.className === 'dtd-ticket-meta')
  const pill = find(meta, (n) => n.props['data-dag-kind'] !== undefined)
  return pill && [pill.props['data-dag-kind'], text(pill)]
}

test('plan review previews inferred read-only kinds and follows owner changes; an explicit kind stays', () => {
  const selected = readOnlyPlan()
  const pane = renderPlan(selected)
  assert.deepEqual(kindBadge(pane, 'R'), ['review', '审查'], 'an omitted kind is inferred from the reviewer owner')
  assert.deepEqual(kindBadge(pane, 'Q'), ['audit', '审计'], 'kindInferred ignores the synthesized report.md')
  assert.deepEqual(kindBadge(pane, 'X'), ['explore', '探索'])
  assert.deepEqual(kindBadge(pane, 'I'), ['review', '审查'], 'an explicit kind on a coding preset is kept')
  assert.equal(kindBadge(pane, 'F'), undefined, 'declared files keep a reviewer ticket in a worktree')

  const moved = renderPlan(selected, { R: 'implementer', Q: 'explorer', X: 'implementer', I: 'auditor', F: 'auditor' })
  assert.equal(kindBadge(moved, 'R'), undefined, 'moving an inferred ticket to a coding owner drops the badge')
  assert.deepEqual(kindBadge(moved, 'Q'), ['explore', '探索'], 'an inferred kind follows the new owner')
  assert.deepEqual(kindBadge(moved, 'X'), ['explore', '探索'], 'an explicit kind never follows the owner')
  assert.deepEqual(kindBadge(moved, 'I'), ['review', '审查'])
  assert.equal(kindBadge(moved, 'F'), undefined)
  assert.equal(kindBadge(renderPlan(selected, { R: '' }), 'R'), undefined, 'the default member is not read-only')
})

test('the parallel-model notice follows the effective read-only kind of the selected owner', () => {
  const selected = readOnlyPlan()
  const clones = [{ id: 'R-m2', cloneOf: 'R', provider: 'acme', model: 'fast-1', reasoningEffort: '' }]
  const notice = (pane) => text(find(pane, (n) => n.props['data-dag-clone-notice'] === 'R'))
  assert.match(notice(renderPlan(selected, null, clones)), /^审查工单：各模型独立出具报告/)
  assert.match(notice(renderPlan(selected, { R: 'implementer' }, clones)), /^这是会修改代码的工单/)
  assert.match(notice(renderPlan(selected, { R: 'explorer' }, clones)), /^探索工单：/)
})

test('rejected and blocked leaf tickets can be superseded like execution errors; tickets with dependents cannot', () => {
  const tip = 'c'.repeat(40)
  const tickets = [
    { id: 'A', title: '旧验收', status: 'REJECTED', dependsOn: [], attempt: 1 },
    { id: 'B', title: '旧受阻', status: 'BLOCKED', dependsOn: [], attempt: 2 },
    { id: 'N', title: '旧异常', status: 'NEEDS_ATTENTION', dependsOn: [], attempt: 1 },
    { id: 'P', title: '有下游', status: 'BLOCKED', dependsOn: [], attempt: 1 },
    { id: 'Z', title: '未开始', status: 'REJECTED', dependsOn: [], attempt: 0 },
    { id: 'C', title: '复测', status: 'INTEGRATED', dependsOn: [], attempt: 1, landedSha: 'd'.repeat(40) },
    { id: 'E', title: '等 P', status: 'PENDING', dependsOn: ['P'], attempt: 0 },
  ]
  const selected = { ...reviewRun(), mode: 'active', total: tickets.length, tickets, verifiedSha: tip,
    counts: { REJECTED: 2, BLOCKED: 2, NEEDS_ATTENTION: 1, INTEGRATED: 1, PENDING: 1 } }
  const card = find(renderCandidate(selected), (n) => n.props['data-dag-supersede'] !== undefined)
  assert.ok(card, 'the supersede entry is shown')
  assert.match(text(card), /用已集成工单替代旧失败工单/)
  const oldSelect = find(card, (n) => n.props['aria-label'] === '旧失败工单')
  const choices = findAll(oldSelect, (n) => n.type === 'option').map((n) => n.props.value).filter(Boolean)
  assert.deepEqual(choices, ['A', 'B', 'N'])

  const onlyRejected = { ...selected, tickets: [tickets[0], tickets[5]] }
  const rejectedCard = find(renderCandidate(onlyRejected), (n) => n.props['data-dag-supersede'] !== undefined)
  assert.ok(rejectedCard, 'a REJECTED leaf alone opens the entry')
  const onlyBlocked = { ...selected, tickets: [tickets[1], tickets[5]] }
  assert.ok(find(renderCandidate(onlyBlocked), (n) => n.props['data-dag-supersede'] !== undefined),
    'a BLOCKED leaf alone opens the entry')
  const withDependent = { ...selected, tickets: [tickets[3], tickets[5], tickets[6]] }
  assert.equal(find(renderCandidate(withDependent), (n) => n.props['data-dag-supersede'] !== undefined), undefined)
})
