import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { Coordinator } from '../src/coordinator.mjs'
import { RunCatalog } from '../src/dashboard.mjs'

// Mount the sidebar with the actual dashboard response and retain hook state across edits.
function sidebar(data) {
  let definition, tab, cursor
  const state = [data, data.selected.key]
  const react = {
    createElement(type, props, ...children) {
      return typeof type === 'function' ? type(props ?? {}) : { props: props ?? {}, children: children.flat() }
    },
    useState(init) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof init === 'function' ? init() : init
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
    useRef: (current) => ({ current }),
    useEffect() {},
  }
  vm.runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
  })
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: {
      inject: (_, fn) => fn(),
      register(meta, component) { if (meta.name === 'sidebar.right.pane.tab') tab = component },
    },
    sidebarRightTabs: { register() {} },
    inject(names, fn) { if (names.includes('sidebarRightTabs')) fn(this) },
  })
  return () => {
    cursor = 0
    return tab({ sessionId: 'captain' })
  }
}

function find(node, attr, value) {
  if (node?.props?.[attr] === value) return node
  for (const child of node?.children ?? []) {
    const match = find(child, attr, value)
    if (match) return match
  }
}

test('live and cold approval previews retain user produces through reassignment and cloning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-f04-'))
  let coordinator
  t.after(async () => {
    await coordinator?.close()
    rmSync(root, { recursive: true, force: true })
  })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init', '--allow-empty'], { cwd: root })
  const catalog = new RunCatalog(join(root, 'profile'))
  const agents = Object.fromEntries(['reviewer', 'auditor', 'implementer'].map((name) =>
    [name, { name, instructions: name, provider: 'acme', model: 'fast-1', maxConcurrent: 0 }]))
  coordinator = new Coordinator({
    agents, requireApproval: true, rememberRun: (...args) => catalog.remember(...args),
    launch: () => assert.fail('staged tickets cannot launch'),
  })
  await coordinator.start({ cwd: root, parentId: 'captain', runId: 'f04', manifest: {
    spec_id: 'f04', tickets: [
      { id: 'A', title: 'Artifact', agent: 'reviewer', produces: ['analysis.json'] },
      { id: 'B', title: 'Implicit report', agent: 'reviewer' },
      { id: 'C', title: 'Declared report', agent: 'implementer', produces: ['report.md'] },
    ],
  } })
  for (const source of [coordinator, { agents, runs: new Map() }]) {
    const data = catalog.read(source, null, 'captain')
    assert.equal(data.selected.attached, source === coordinator)
    assert.equal(data.selected.mode, 'staged')
    assert.deepEqual(data.selected.tickets.map((t) => t.readOnly), [false, true, false])
    const render = sidebar(data)
    const pane = render()
    const badge = (tree, id, kind) => find(find(tree, 'data-dag-ticket-route', id), 'data-dag-kind', kind)
    assert.equal(badge(pane, 'A', 'review'), undefined)
    assert.ok(badge(pane, 'B', 'review'))
    assert.deepEqual(data.selected.tickets.map((t) => t.hasUserProduces), [true, false, true])
    assert.ok(data.selected.tickets.every((t) => !Object.hasOwn(t, 'produces')))
    if (!data.selected.attached) continue
    for (const id of ['A', 'B', 'C']) {
      find(pane, 'aria-label', id + ' 的负责人').props.onChange({ target: { value: 'auditor' } })
      find(pane, 'data-dag-add-clone', id).props.onClick()
    }
    const moved = render()
    for (const id of ['A', 'B', 'C']) {
      assert.equal(Boolean(badge(moved, id, 'audit')), id === 'B')
      const notice = find(moved, 'data-dag-clone-notice', id).children.join('')
      assert.match(notice, id === 'B' ? /独立出具报告/ : /各自提交并试合并/)
    }
  }
})
