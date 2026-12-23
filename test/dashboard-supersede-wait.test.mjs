import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { RunCatalog, readLedger } from '../src/dashboard.mjs'
import { RunStore, normalizeAppend, normalizeManifest } from '../src/store.mjs'

const start = 'a'.repeat(40)
const source = 'c'.repeat(40)
const entry = { runId: 'replace', parentId: 'owner' }

function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-supersede-wait-'))
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const meta = {
    ...entry, repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/replace', baseSha: start, policyHash: 'p',
    manifest: normalizeManifest({ spec_id: 'replace', final_verification: { mode: 'required' }, tickets: [
      { id: 'A', title: 'A' }, { id: 'B', title: 'B' },
      { id: 'V', title: 'V', depends_on: ['A', 'B'], final_verifier: true, acceptance: ['works'] },
    ] }, {}),
  }
  db.init(meta)
  const claim = (id, baseSha) =>
    db.claim(id, { baseSha, childId: 'child-' + id, path: '/wt/' + id, branch: 'ticket/' + id })
  return {
    db, file, meta,
    fail(id) {
      const row = claim(id, start)
      assert.equal(db.move(id, row.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'broken' }), true)
    },
    integrate(id, oldTip, tip) {
      const row = claim(id, oldTip)
      assert.equal(db.move(id, row.lease, 'RUNNING', 'SUBMITTED', { sourceSha: source }), true)
      assert.equal(db.intent(id, row.lease, { oldTip, sourceSha: source, candidateSha: tip }), true)
      assert.equal(db.finish(id, row.lease, tip), true)
    },
    append: (tickets) => db.append(normalizeAppend(tickets, {}), { policyHash: 'p' }),
    cold: (id) => readLedger(file, entry, true, 16).tickets.find((row) => row.id === id),
  }
}

test('a cold ledger read counts replaced upstreams of the final verifier as satisfied', (t) => {
  const { db, fail, integrate, append, cold } = ledger(t)
  const [tip1, tip2] = ['b'.repeat(40), 'd'.repeat(40)]
  fail('A')
  append([{ id: 'R', title: 'R', supersedes: ['A'], supersede_reason: 'covers A' }])
  assert.deepEqual(cold('R').supersedes, ['A'])
  assert.equal(cold('R').supersedeReason, 'covers A')
  assert.ok(!('supersedes' in cold('A')) && !('supersedeReason' in cold('A')))
  assert.deepEqual(cold('V').waitReason, { kind: 'dependencies', done: 0, total: 3 })

  integrate('R', start, tip1)
  assert.deepEqual(cold('V').waitReason, { kind: 'dependencies', done: 1, total: 3 })
  assert.equal(db.supersede('A', { attempt: 1, replacementId: 'R', replacementSha: tip1, tipSha: tip1,
    reason: 'covers A', mode: 'auto', actor: 'dag_add' }), true)
  assert.deepEqual(cold('V').waitReason, { kind: 'dependencies', done: 2, total: 3 })

  integrate('B', tip1, tip2)
  assert.equal(cold('V').status, 'PENDING')
  assert.equal(cold('V').waitReason, null)
})

test('the catalog projects planned and automatic replacements from an unattached ledger', (t) => {
  const { db, file, meta, fail, integrate, append } = ledger(t)
  const tip = 'b'.repeat(40)
  fail('A')
  append([{ id: 'R', title: 'R', supersedes: ['A'] }])
  integrate('R', start, tip)
  db.supersede('A', { attempt: 1, replacementId: 'R', replacementSha: tip, tipSha: tip,
    reason: 'covers A', mode: 'auto', actor: 'dag_add' })
  const catalog = new RunCatalog()
  catalog.remember(file, meta, 1000)
  const { selected } = catalog.read({ maxWorkers: 4, agents: {}, runs: new Map() }, null)
  assert.deepEqual(selected.supersessions,
    { A: { replacementId: 'R', reason: 'covers A', mode: 'auto', actor: 'dag_add' } })
  assert.deepEqual(selected.tickets.find((row) => row.id === 'R').supersedes, ['A'])
  assert.ok(selected.tickets.every((row) => !('supersedeReason' in row)))
})

test('the catalog keeps the legacy shape of a live replacement record without mode or actor', (t) => {
  const { file, meta } = ledger(t)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, 1000)
  const { selected } = catalog.read({
    maxWorkers: 4, agents: {}, runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active', complete: false, counts: { SUPERSEDED: 2, INTEGRATED: 1 },
      supersessions: { A: { replacementId: 'C', reason: 'old' },
        B: { replacementId: 'C', reason: 'new', mode: 'auto', actor: 'dag_add', hidden: true } },
      tickets: [{ id: 'A', status: 'CANCELLED', supersedes: [] }, { id: 'B', status: 'CANCELLED' },
        { id: 'C', status: 'INTEGRATED', landedSha: 'b'.repeat(40), supersedes: ['B'], supersedeReason: 'new' }],
    }),
  }, null)
  assert.deepEqual(selected.supersessions, { A: { replacementId: 'C', reason: 'old' },
    B: { replacementId: 'C', reason: 'new', mode: 'auto', actor: 'dag_add' } })
  assert.deepEqual(selected.tickets.map((row) => [row.supersedes, row.supersedeReason]),
    [[undefined, undefined], [undefined, undefined], [['B'], 'new']])
})

// Like the board tests, render through the DSH slots with seeded React state.
function board(tickets, { picked = null, supersessions } = {}) {
  let definition
  vm.runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    AbortController, URLSearchParams, fetch: () => new Promise(() => {}),
  })
  const counts = {}
  for (const row of tickets) counts[row.status] = (counts[row.status] ?? 0) + 1
  const run = { key: 'e'.repeat(64), runId: 'demo', mode: 'active', complete: false, total: tickets.length, counts, supersessions,
    tickets: tickets.map((row) => ({ dependsOn: [], attempt: 1, ...row })) }
  // Dashboard's four hooks, then the filter, two folds, hovered and selected ticket.
  const queue = [{ runs: [run], selected: run }, run.key, '', null, null, 'all', false, true, null, picked]
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [queue.length ? queue.shift() : typeof init === 'function' ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useEffect: (effect) => { effect() },
  }
  const registered = new Map()
  const slots = { inject: (_, fn) => fn(), register: (meta, component) => registered.set(meta.name, component) }
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots,
    inject: (names, fn) => {
      if (names.includes('sidebarRight')) fn({ effect: (f) => f(), slots, sidebarRightTabs: { register: () => {} } })
    },
  })
  return render(registered.get('sidebar.right.pane.tab')({}))
}
function render(node) {
  if (!node || typeof node !== 'object') return node == null || typeof node === 'boolean' ? null : String(node)
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { ...node, children: node.children.map(render).filter((child) => child !== null) }
}
const text = (node) => typeof node === 'string' ? node : node.children.map(text).join('')
function find(node, match) {
  if (typeof node === 'string') return undefined
  if (match(node)) return node
  for (const child of node.children) {
    const found = find(child, match)
    if (found) return found
  }
}
const byData = (root, name, value) => find(root, (n) => n.props['data-dag-' + name] === value)
const detail = (root, id) => text(byData(root, 'detail', id))

const replaced = [
  { id: 'A', status: 'CANCELLED' },
  { id: 'C', status: 'INTEGRATED', supersedes: ['A'] },
  { id: 'D', status: 'PENDING', dependsOn: ['A'] },
  { id: 'V', status: 'PENDING', agent: 'verifier', finalVerifier: true, dependsOn: ['A', 'C'] },
]
const auto = { A: { replacementId: 'C', reason: '包含 A', mode: 'auto', actor: 'dag_add' } }

test('only the edge from a replaced ticket to the final verifier is de-emphasised', () => {
  const root = board(replaced, { supersessions: auto })
  const mark = (edge) => byData(root, 'edge', edge).props['data-superseded']
  assert.equal(mark('A>V'), 'true')
  assert.equal(mark('C>V'), undefined)
  assert.equal(mark('A>D'), undefined, 'an ordinary dependent still waits for the cancelled ticket')
  assert.match(text(find(root, (n) => n.type === 'style')),
    /\.dtd-edges path\[data-superseded=true\] \{stroke-dasharray:4 3;opacity:\.35\}/)
})

test('the detail card names automatic, manual and legacy replacements', () => {
  assert.match(detail(board(replaced, { supersessions: auto, picked: 'A' }), 'A'), /替代工单：C（自动） · 包含 A/)
  assert.match(detail(board(replaced, { supersessions: auto, picked: 'C' }), 'C'), /已声明替代：A/)
  for (const over of [{}, { mode: 'manual', actor: 'authenticated-owner' }]) {
    const supersessions = { A: { replacementId: 'C', reason: '包含 A', ...over } }
    assert.match(detail(board(replaced, { supersessions, picked: 'A' }), 'A'), /替代工单：C · 包含 A/)
  }
})

test('planned replacements are linked from both tickets until the replacement stops being active', () => {
  for (const status of ['REJECTED', 'BLOCKED', 'NEEDS_ATTENTION']) {
    for (const active of ['PENDING', 'RUNNING', 'SUBMITTED', 'PUBLISHING']) {
      const tickets = [{ id: 'A', status }, { id: 'B', status }, { id: 'R', status: active, supersedes: ['A', 'B'] }]
      assert.match(detail(board(tickets, { picked: 'A' }), 'A'), /已有替代工单：R（集成后自动替代）/)
      assert.match(detail(board(tickets, { picked: 'R' }), 'R'), /计划替代：A、B/)
    }
  }
  for (const status of ['REJECTED', 'INTEGRATED', 'CANCELLED']) {
    const tickets = [{ id: 'A', status: 'BLOCKED' }, { id: 'R', status, supersedes: ['A'] }]
    assert.doesNotMatch(detail(board(tickets, { picked: 'A' }), 'A'), /已有替代工单/)
  }
})

test('a pending final verifier never repeats a stale dependency count for replaced tickets', () => {
  const stale = { kind: 'dependencies', done: 1, total: 2 }
  const ready = board(replaced.map((row) => row.id === 'V' ? { ...row, waitReason: stale } : row),
    { supersessions: auto, picked: 'V' })
  assert.match(detail(ready, 'V'), /待派工[\s\S]*上游 A、C · 均已处理/)
  assert.doesNotMatch(detail(ready, 'V'), /等待依赖/)
  assert.equal(byData(ready, 'wait', 'dependencies'), undefined)

  const partial = board([...replaced.slice(0, 2), { id: 'B', status: 'RUNNING' },
    { ...replaced[3], dependsOn: ['A', 'C', 'B'], waitReason: { ...stale, total: 3 } }],
  { supersessions: auto, picked: 'V' })
  assert.match(detail(partial, 'V'), /等待依赖 \(2\/3\)[\s\S]*等待 B/)
})
