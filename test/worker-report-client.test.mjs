import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

function board(run) {
  let definition
  vm.runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (d) => { definition = d } } },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    AbortController, URLSearchParams, fetch: () => new Promise(() => {}),
  })
  const queue = [{ runs: [run], selected: run }, run.key]
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [queue.length ? queue.shift() : typeof init === 'function' ? init() : init, () => {}],
    useRef: (current) => ({ current }), useEffect() {},
  }
  const registered = new Map()
  const slots = { inject: (_, fn) => fn(), register: (meta, component) => registered.set(meta.name, component) }
  definition.factory(() => react).apply({ effect: (fn) => fn(), slots,
    inject: (names, fn) => { if (names.includes('sidebarRight')) fn({ effect: (f) => f(), slots, sidebarRightTabs: { register() {} } }) },
  })
  function render(node) {
    if (!node || typeof node !== 'object') return node == null || typeof node === 'boolean' ? null : String(node)
    if (typeof node.type === 'function') return render(node.type(node.props))
    return { ...node, children: node.children.map(render).filter((child) => child !== null) }
  }
  return render(registered.get('sidebar.right.pane.tab')({}))
}
function find(node, predicate) {
  if (typeof node === 'string') return null
  if (predicate(node)) return node
  for (const child of node.children) { const found = find(child, predicate); if (found) return found }
  return null
}
const text = (node) => typeof node === 'string' ? node : node.children.map(text).join('')

test('ticket details show current and historical reports as plain text with provenance', () => {
  const report = { runId: 'reports', ticketId: 'A', attempt: 2, childId: 'current-child', sourceSha: 'current-source',
    text: '<img src=x onerror="alert(1)"> literal worker text', truncated: true }
  const run = { key: 'e'.repeat(64), runId: 'reports', mode: 'active', complete: true, counts: { INTEGRATED: 1 },
    tickets: [{ id: 'A', title: 'A', status: 'INTEGRATED', attempt: 2, dependsOn: [], workerReport: report,
      previousWorkerReports: [{ ...report, attempt: 1, childId: 'old-child', sourceSha: 'old-source', text: 'Prior attempt observations', truncated: false }] }] }
  const section = find(board(run), (n) => n.props['data-dag-worker-report'] === 'A')
  assert.ok(section)
  assert.match(text(section), /本次提交报告 · 第 2 次尝试/)
  assert.match(text(section), /历史尝试报告 · 第 1 次尝试/)
  assert.match(text(section), /current-source/)
  assert.match(text(section), /old-child/)
  assert.match(text(section), /成员自述，仅供交接参考/)
  assert.match(text(section), /已截断/)
  assert.equal(find(section, (n) => n.type === 'pre').children[0], report.text)
  assert.equal(find(section, (n) => n.type === 'img' || n.props.dangerouslySetInnerHTML), null)
  run.tickets[0].workerReport = null
  run.tickets[0].previousWorkerReports = []
  assert.equal(find(board(run), (n) => n.props['data-dag-worker-report'] === 'A'), null)
})
