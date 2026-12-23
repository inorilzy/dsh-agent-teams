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

const efforts = (...ids) => ids.map((id) => ({ id, name: id }))
const catalog = {
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      models: [
        { id: 'fast-1', name: 'Fast 1', efforts: [] },
        { id: 'deep-2', name: 'Deep 2', efforts: efforts('low', 'high') },
        { id: 'mid-3', name: 'Mid 3', efforts: efforts('high') },
      ],
    },
  ],
  failures: [],
}
const emptyCatalog = { providers: [], failures: [] }

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r))
}

// Stateful React stand-in: hook state lives per component path across renders,
// so polls, edits and resets behave as they do on the page.
function mount(slot, props, { run, modelCatalog = catalog } = {}) {
  let definition
  let current = run
  const posts = []
  const timers = []
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
    clearTimeout: (id) => {
      if (timers[id - 1]) timers[id - 1].cleared = true
    },
    fetch: async (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push(body)
        return { ok: true, status: 200, text: async () => '', json: async () => ({}) }
      }
      const body = String(url).includes('api/agent-teams.models') ? modelCatalog : { runs: [current], selected: current }
      return { ok: true, status: 200, json: async () => body }
    },
    AbortController,
    URLSearchParams,
    structuredClone,
  })

  const instances = new Map()
  let active = null
  let effects = []
  const hook = (init) => {
    const inst = active
    const at = inst.cursor++
    if (!(at in inst.hooks)) inst.hooks[at] = init()
    return [inst, at]
  }
  const react = {
    createElement: (type, p, ...children) => ({ type, props: p ?? {}, children: children.flat(Infinity) }),
    useState(init) {
      const [inst, at] = hook(() => (typeof init === 'function' ? init() : init))
      return [inst.hooks[at], (next) => {
        inst.hooks[at] = typeof next === 'function' ? next(inst.hooks[at]) : next
      }]
    },
    useRef(value) {
      const [inst, at] = hook(() => ({ current: value }))
      return inst.hooks[at]
    },
    useEffect(fn, deps) {
      const [inst, at] = hook(() => ({}))
      const prev = inst.hooks[at].deps
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev[i]))) effects.push({ slot: inst.hooks[at], fn, deps })
    },
  }
  const slots = {}
  const register = (meta, component) => (slots[meta.name] = component)
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: { inject: (_, fn) => fn(), register },
    inject(_, fn) {
      fn({
        effect: (f) => f(),
        slots: { inject: (__, f) => f(), register },
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: { openTab: () => {}, openResource: () => {}, isExpanded: () => false },
        sessions: { refreshSubagents: async () => {}, subagentAddress: () => undefined, openSubagent: () => {} },
        get: () => undefined,
        uiConversation: { events: { register: () => () => {} } },
        configForms: { get: () => ({ getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, mutate: async () => true }) },
      })
    },
  })

  const renderNode = (node, path) => {
    if (Array.isArray(node))
      return node.map((child, i) => renderNode(child, path + '/' + (child?.props?.key ?? i))).filter((n) => n !== null)
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node !== 'object') return String(node)
    if (typeof node.type === 'function') {
      let inst = instances.get(path)
      if (inst?.type !== node.type) instances.set(path, (inst = { type: node.type, hooks: [] }))
      const outer = active
      active = inst
      inst.cursor = 0
      try {
        return renderNode(node.type({ ...node.props, children: node.children }), path + '/@')
      } finally {
        active = outer
      }
    }
    return { type: node.type, props: node.props, children: renderNode(node.children, path + '/' + node.type) }
  }
  const app = {
    posts,
    render() {
      effects = []
      const tree = renderNode({ type: slots[slot], props, children: [] }, 'root')
      for (const e of effects) {
        e.slot.cleanup?.()
        const cleanup = e.fn()
        e.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        e.slot.deps = e.deps ?? []
      }
      return tree
    },
    async init() {
      for (let i = 0; i < 3; i++) {
        app.render()
        await settle()
      }
      return app.render()
    },
    async poll(next) {
      current = next
      const timer = timers.findLast((t) => !t.cleared && !t.fired && t.ms === 2000)
      assert.ok(timer, 'expected a pending dashboard poll')
      timer.fired = true
      timer.fn()
      await settle()
      return app.render()
    },
    get: (match) => find(app.render(), match),
    label: (name) => app.get((n) => n.props['aria-label'] === name),
    data: (name, value) => app.get((n) => n.props[name] !== undefined && (value === undefined || n.props[name] === value)),
    button: (name) => app.get((n) => n.type === 'button' && text(n) === name),
    pickModel(name, value) {
      app.label(name).props.onClick()
      const box = app.get((n) => n.props.className === 'dtd-model-search' && find(n, (c) => c.props['aria-label'] === name))
      const option = find(box, (n) => n.props['data-dag-model-option'] === value)
      assert.ok(option, 'missing option ' + value)
      option.props.onClick()
    },
    pick: (name, value) => app.label(name).props.onChange({ target: { value } }),
  }
  return app
}

const text = (node) => (typeof node === 'string' ? node : node.type === 'style' ? '' : node.children.map(text).join(''))
const findAll = (node, match, out = []) => {
  if (typeof node === 'string') return out
  if (match(node)) out.push(node)
  for (const child of node.children) findAll(child, match, out)
  return out
}
const find = (node, match) => findAll(node, match)[0]
const key = (provider, model) => JSON.stringify([provider, model])

const paneProps = { sessionId: 'captain' }
const planPane = async (run, opts) => {
  const app = mount('sidebar.right.pane.tab', paneProps, { run, ...opts })
  await app.init()
  return app
}

// ---- G06: delivery card and badge ----

async function deliveryPane(delivery, extra = {}) {
  const run = {
    key: 'k'.repeat(64), runId: 'b5', parentId: 'captain', mode: 'active', attached: true, complete: true, hasChanges: true,
    baseRef: 'main', integrationRef: 'refs/heads/integration/b5', verifiedSha: 'a'.repeat(40),
    total: 1, counts: { INTEGRATED: 1 },
    tickets: [{ id: 'A', title: 'A', status: 'INTEGRATED', dependsOn: [], attempt: 1 }],
    delivery, ...extra,
  }
  const app = await planPane(run)
  const card = app.data('data-dag-branch')
  assert.ok(card, 'expected the delivery card')
  const part = (name) => {
    const node = find(card, (n) => n.props[name] !== undefined)
    return node ? text(node) : null
  }
  return {
    badge: text(find(card, (n) => n.props.className === 'dtd-pill')),
    pill: text(app.data('data-dag-delivery-pill')),
    status: part('data-dag-delivery-status'),
    error: part('data-dag-delivery-error'),
    fallback: part('data-dag-delivery-fallback'),
    push: part('data-dag-deliver-pr'),
    all: text(card),
  }
}

test('G06: a reused non-draft PR is never called a draft', async () => {
  const pr = { status: 'pr_created', provider: 'github', number: 12, draft: false, reused: true, automatic: true }
  const view = await deliveryPane(pr)
  assert.equal(view.badge, 'PR #12')
  assert.equal(view.pill, 'PR #12')
  assert.equal(view.status, '已推送并复用现有 GitHub PR #12')
  assert.equal(view.push, '重新推送 PR')
  assert.doesNotMatch(view.all, /Draft/)

  const fallback = await deliveryPane({ ...pr, fallbackFrom: 'merge-ff', fallbackReason: 'main 已分叉' })
  assert.equal(fallback.fallback, '快进合并未成功，已自动降级为复用现有 PR：main 已分叉')
})

test('G06: created drafts keep the draft wording, including ledgers without a draft flag', async () => {
  const github = await deliveryPane({ status: 'pr_created', provider: 'github', number: 3, draft: true, reused: false })
  assert.equal(github.badge, 'Draft PR #3')
  assert.equal(github.status, '已创建 GitHub Draft PR #3')
  const gitlab = await deliveryPane({ status: 'pr_created', provider: 'gitlab', number: 9, fallbackFrom: 'merge-ff', fallbackReason: 'X' })
  assert.equal(gitlab.badge, 'Draft MR !9')
  assert.equal(gitlab.status, '已创建 GitLab Draft MR !9')
  assert.equal(gitlab.fallback, '快进合并未成功，已自动降级为 Draft MR：X')
})

test('G06: an unconfirmed GitLab MR asks for a manual check and reports whether anything was pushed', async () => {
  const base = { status: 'failed', provider: 'gitlab', reason: 'mr_unconfirmed', automatic: true, error: '远端未返回链接' }
  const pushed = await deliveryPane({ ...base, upToDate: false })
  assert.equal(pushed.badge, 'MR 待核对')
  assert.match(pushed.status, /集成分支已推送成功.*未确认创建 GitLab MR.*人工核对/)
  assert.doesNotMatch(pushed.all, /自动交付失败|没有新提交/)
  assert.equal(pushed.push, '核对后重试创建 Draft MR')

  const upToDate = await deliveryPane({ ...base, upToDate: true })
  assert.match(upToDate.status, /没有新提交可推送.*未确认创建 GitLab MR/)
  assert.doesNotMatch(upToDate.status, /已推送成功/)

  const fallback = await deliveryPane({ ...base, upToDate: false, error: '无法快进', fallbackFrom: 'merge-ff', fallbackError: '远端未返回链接' })
  assert.equal(fallback.error, '无法快进；降级已推送分支，但未确认创建 GitLab MR：远端未返回链接')
})

test('G06: a manually triggered failure is not reported as automatic or as a fallback', async () => {
  const manual = await deliveryPane({ status: 'failed', automatic: false, action: 'pr', error: '推送被拒' })
  assert.equal(manual.status, '交付失败')
  assert.equal(manual.error, '推送被拒')
  assert.doesNotMatch(manual.all, /自动|降级/)
  const auto = await deliveryPane({ status: 'failed', automatic: true, error: '无法快进', fallbackError: '推送被拒' })
  assert.equal(auto.status, '自动交付失败')
  assert.equal(auto.error, '无法快进；降级创建 Draft PR / MR 也失败：推送被拒')
})

// ---- G08: plan delivery ----

const stagedRun = (extra = {}) => ({
  key: 'k'.repeat(64), runId: 'b5', parentId: 'captain', mode: 'staged', attached: true, revision: '1'.repeat(64),
  total: 2, counts: { PENDING: 2 }, baseRef: 'main',
  deliveryConfig: { mode: 'manual', prProvider: 'auto' }, defaultPrProvider: 'auto',
  presets: [
    { id: 'implementer', name: '实现者', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { id: 'docs', name: '文档员', provider: 'acme', model: 'mid-3', reasoningEffort: 'high' },
  ],
  tickets: [
    { id: 'A', title: 'A', agent: 'implementer', status: 'PENDING', dependsOn: [], attempt: 0 },
    { id: 'D', title: 'D', agent: 'docs', status: 'PENDING', dependsOn: ['A'], attempt: 0 },
  ],
  ...extra,
})
const MODE = '本轮完成后交付方式'
const RESET = '恢复计划原值'

test('G08: an untouched delivery choice follows polls; an edited one survives them and resets with the plan', async () => {
  const app = await planPane(stagedRun())
  assert.equal(app.label(MODE).props.value, 'manual')
  assert.equal(app.button(RESET), undefined)

  await app.poll(stagedRun({ deliveryConfig: { mode: 'pr', prProvider: 'auto' } }))
  assert.equal(app.label(MODE).props.value, 'pr')
  assert.equal(app.button(RESET), undefined, 'following the plan is not a user change')

  app.pick(MODE, 'merge-ff')
  assert.equal(app.label(MODE).props.value, 'merge-ff')
  assert.match(text(app.data('data-dag-delivery-override')), /已修改.*计划原值：自动推送并创建/)
  assert.ok(app.button(RESET), 'a delivery edit alone counts as a change')

  await app.poll(stagedRun())
  assert.equal(app.label(MODE).props.value, 'merge-ff')

  app.button(RESET).props.onClick()
  assert.equal(app.label(MODE).props.value, 'manual')
  assert.equal(app.data('data-dag-delivery-override'), undefined)
  assert.equal(app.button(RESET), undefined)

  app.button('确认并启动').props.onClick()
  await settle()
  assert.equal(app.posts[0].deliveryMode, undefined, 'a reset choice is not sent')
})

test('G08: approval sends the chosen mode, and picking the planned mode again drops the override', async () => {
  const app = await planPane(stagedRun())
  app.pick(MODE, 'pr')
  app.pick(MODE, 'manual')
  assert.equal(app.button(RESET), undefined)
  app.pick(MODE, 'pr')
  app.button('确认并启动').props.onClick()
  await settle()
  assert.equal(app.posts[0].deliveryMode, 'pr')
})

test('G08: the plan shows its PR provider and how it differs from the plugin default', async () => {
  const app = await planPane(stagedRun())
  assert.match(text(app.data('data-dag-pr-provider')), /自动识别.*与插件默认一致/)
  await app.poll(stagedRun({ deliveryConfig: { mode: 'pr', prProvider: 'gitlab' } }))
  assert.match(text(app.data('data-dag-pr-provider', 'gitlab')), /GitLab.*与插件默认不同（默认：自动识别/)
  await app.poll(stagedRun({ deliveryConfig: { mode: 'pr', prProvider: 'github' }, defaultPrProvider: undefined }))
  assert.doesNotMatch(text(app.data('data-dag-pr-provider', 'github')), /默认/, 'no comparison without a known default')
})

// ---- G11: clones, empty catalog, bulk effort ----

const contextRun = (upstream) => {
  const ids = Array.from({ length: upstream }, (_, i) => 'R' + i)
  const inputs = ids.flatMap((id) => [{ ticketId: id, kind: 'summary' }, { ticketId: id, kind: 'report' }])
  return stagedRun({
    tickets: [
      ...ids.map((id) => ({ id, title: id, agent: 'docs', status: 'PENDING', dependsOn: [], attempt: 0 })),
      { id: 'SUM', title: 'SUM', agent: 'docs', status: 'PENDING', dependsOn: ids, attempt: 0, contextInputs: { inputs, maxChars: 6000 } },
    ],
  })
}

test('G11: adding a clone stops before a downstream ticket exceeds 32 context inputs', async () => {
  const app = await planPane(contextRun(15)) // 30 inputs; one clone of any source adds 2.
  app.data('data-dag-add-clone', 'R0').props.onClick()
  assert.ok(app.data('data-dag-clone', 'R0-m2'), 'exactly 32 is allowed')
  assert.equal(app.data('data-dag-clone-error'), undefined)

  app.data('data-dag-add-clone', 'R1').props.onClick()
  assert.equal(app.data('data-dag-clone', 'R1-m2'), undefined)
  const alert = app.data('data-dag-clone-error', 'R1')
  assert.equal(alert.props.role, 'alert')
  assert.match(text(alert), /SUM 的上下文输入达到 34 项，超过上限 32 项/)

  // The consumer itself has no limit on siblings, and success clears the notice.
  app.data('data-dag-add-clone', 'SUM').props.onClick()
  assert.ok(app.data('data-dag-clone', 'SUM-m2'))
  assert.equal(app.data('data-dag-clone-error'), undefined)

  app.label('移除并行实例 R0-m2').props.onClick()
  app.data('data-dag-add-clone', 'R1').props.onClick()
  assert.ok(app.data('data-dag-clone', 'R1-m2'), 'removing a clone frees its inputs')
})

test('G11: a clone ID that cannot be generated is reported instead of thrown', async () => {
  const run = stagedRun()
  run.tickets[0].id = 'bad..id'
  run.tickets[1].dependsOn = ['bad..id']
  const app = await planPane(run)
  app.data('data-dag-add-clone', 'bad..id').props.onClick()
  assert.match(text(app.data('data-dag-clone-error', 'bad..id')), /无法为工单生成合法并行实例 ID/)
  assert.equal(app.data('data-dag-clone'), undefined)
})

test('G11: picking the saved model with an empty catalog keeps its effort', async () => {
  const value = { agents: { docs: { instructions: 'Docs.', provider: 'acme', model: 'deep-2', reasoningEffort: 'high' } } }
  const form = { state: { status: 'ready', value, writable: true, revision: 1 }, mutate: async () => true }
  const settings = (modelCatalog) => mount('plugins.row.config', { view: 'detail', form }, { modelCatalog })
  const app = settings(emptyCatalog)
  await app.init()
  app.pickModel('docs 的模型', key('acme', 'deep-2'))
  assert.equal(app.label('docs 的思考强度').props.value, 'high')
  app.pickModel('docs 的模型', '')
  assert.equal(app.label('docs 的思考强度').props.value, '', 'the host default carries no effort')

  const listed = settings(catalog)
  await listed.init()
  listed.pickModel('docs 的模型', key('acme', 'fast-1'))
  assert.equal(listed.label('docs 的思考强度').props.value, '', 'a listed model still resets the effort')
})

test('G11: bulk effort falls back to the model default for members whose model lacks it', async () => {
  const app = await planPane(stagedRun())
  app.label('选择 实现者').props.onChange()
  app.label('选择 文档员').props.onChange()
  app.pickModel('批量修改模型', key('acme', 'deep-2'))
  app.pickModel('文档员 的模型', key('acme', 'mid-3')) // mid-3 has no "low"
  app.pick('批量修改思考强度', 'low')
  assert.equal(app.label('实现者 的思考强度').props.value, 'low')
  assert.equal(app.label('文档员 的思考强度').props.value, '')
  assert.match(text(app.get((n) => n.props.className === 'dtd-hint dtd-member-notice')), /^文档员：.*不支持所选思考强度/)

  // The stored edit is clean: a plan or model change later does not revive "low".
  app.pickModel('文档员 的模型', key('acme', 'deep-2'))
  assert.equal(app.label('文档员 的思考强度').props.value, '')
  app.button('确认并启动').props.onClick()
  await settle()
  assert.deepEqual(app.posts[0].choices.map((c) => [c.id, c.model, c.reasoningEffort]), [['A', 'deep-2', 'low'], ['D', 'deep-2', '']])
})

// ---- The host sends what the review needs ----

test('the real dashboard carries context inputs and the default provider, and the client limit matches approval', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-b5-ui-'))
  let co
  resetProviderCache()
  t.after(async () => {
    resetProviderCache()
    await co?.close()
    rmSync(root, { recursive: true, force: true })
  })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty'], { cwd: root })
  const runs = new RunCatalog(join(root, 'profile'))
  co = new Coordinator({
    agents: { reviewer: { name: '审查', instructions: 'Review.', provider: '', model: '' } },
    requireApproval: true,
    prProvider: 'github',
    rememberRun: (...args) => runs.remember(...args),
    launch: async () => ({ dispose: async () => {}, result: new Promise(() => {}) }),
  })
  const endpoints = {}
  const ctx = { connection: { fetch: { register: (r) => (endpoints[r.path] = r) } } }
  mountDashboard(ctx, runs, co, () => undefined)
  mountApproval(ctx, runs, co, () => undefined)

  const ids = Array.from({ length: 16 }, (_, i) => 'R' + i)
  const review = { kind: 'review', agent: 'reviewer' }
  await co.start({
    cwd: root, parentId: 'captain', runId: 'b5-ui',
    manifest: {
      spec_id: 'b5-ui',
      delivery: { mode: 'manual', prProvider: 'gitlab' },
      final_verification: { mode: 'skip', reason: 'test' },
      tickets: [
        ...ids.map((id) => ({ id, title: id, ...review })),
        { id: 'SUM', title: 'SUM', ...review, depends_on: ids,
          context_inputs: { inputs: ids.flatMap((id) => [{ ticketId: id, kind: 'summary' }, { ticketId: id, kind: 'report' }]) } },
      ],
    },
  })
  const res = await endpoints['/api/agent-teams.dashboard'].fetch(new Request('http://x/api/agent-teams.dashboard?parent=captain'))
  const { selected } = await res.json()
  assert.equal(selected.defaultPrProvider, 'github')
  assert.equal(selected.tickets.find((x) => x.id === 'SUM').contextInputs.inputs.length, 32)

  const app = await planPane(selected)
  assert.match(text(app.data('data-dag-pr-provider', 'gitlab')), /与插件默认不同（默认：GitHub/)
  app.data('data-dag-add-clone', 'R0').props.onClick()
  assert.match(text(app.data('data-dag-clone-error', 'R0')), /达到 34 项/)

  // The host refuses the plan the client just declined to build.
  const refused = await endpoints['/api/agent-teams.approve'].fetch(new Request('http://x/api/agent-teams.approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
    body: JSON.stringify({
      key: selected.key, action: 'approve', revision: selected.revision,
      choices: selected.tickets.flatMap((x) => [
        { id: x.id, agent: 'reviewer', provider: '', model: '', reasoningEffort: '' },
        ...(x.id === 'R0' ? [{ id: 'R0-m2', cloneOf: 'R0', agent: 'reviewer', provider: '', model: '', reasoningEffort: '' }] : []),
      ]),
    }),
  }))
  assert.equal(refused.ok, false)
  assert.match(await refused.text(), /at most 32/)
})
