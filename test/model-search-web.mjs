import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const chrome = process.env.DSH_TEST_CHROME
const driver = process.env.DSH_TEST_PUPPETEER
// Points to a local React 18.3 UMD installation (react and react-dom).
const reactRoot = process.env.DSH_TEST_REACT_UMD_ROOT

test('Chrome: search and select models in the staged sidebar', {
  skip: !(chrome && driver && reactRoot) && 'Set DSH_TEST_CHROME, DSH_TEST_PUPPETEER and DSH_TEST_REACT_UMD_ROOT',
  timeout: 45000,
}, async (t) => {
  const puppeteer = (await import(pathToFileURL(resolve(driver)).href)).default
  const browser = await puppeteer.launch({
    executablePath: chrome, headless: true,
    args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  // Render the real sidebar client with a deterministic host snapshot/catalog.
  // No work is dispatched and the current DSH user profile is not loaded.
  await page.setViewport({ width: 920, height: 800 })
  await page.setContent('<div id="root" style="margin-left:auto;width:355px;height:760px"></div>')
  await page.addScriptTag({ path: join(reactRoot, 'react/umd/react.production.min.js') })
  await page.addScriptTag({ path: join(reactRoot, 'react-dom/umd/react-dom.production.min.js') })
  await page.evaluate(() => {
    window.__ModuleLoader__ = { load: (definition) => { window.plugin = definition } }
    const efforts = [{ id: 'high', name: 'High' }]
    const impl = { provider: 'acme', model: 'old-1', reasoningEffort: 'high' }
    const presets = [{ id: 'impl', name: '实现者', ...impl },
      { id: 'qa', name: '测试员', provider: 'legacy', model: 'saved-route', reasoningEffort: '' }]
    const run = { key: 'a'.repeat(64), revision: 'b'.repeat(64), runId: 'model-search',
      parentId: 'captain', mode: 'staged', attached: true, counts: { PENDING: 2 }, total: 2, maxWorkers: 4,
      checks: {}, presets, tickets: presets.map(({ id, name, ...route }, i) => ({
        id: 'AB'[i], title: name, status: 'PENDING', dependsOn: [], attempt: 0, agent: id, route,
      })) }
    run.tickets.push(...Array.from({ length: 8 }, (_, i) => ({
      ...run.tickets[0], id: 'A' + (i + 2), title: '实现工单 ' + (i + 2),
    })))
    run.total = run.counts.PENDING = 10
    const catalog = { providers: [
      { id: 'acme', name: '思考模型', models: [{ id: 'old-1', name: 'Old', efforts },
        ...Array.from({ length: 180 }, (_, i) => ({ id: 'extra-' + i, name: 'Extra ' + i, efforts: [] }))] },
      { id: 'routing-group', name: '自定义路由', models: [
        { id: 'opus-latest', name: 'Opus 5.5', efforts: [...efforts, { id: 'low', name: 'Low' }] },
        { id: 'gemini-v3', name: 'Gemini', efforts: [] },
      ] },
    ] }
    window.fixturePosts = []
    window.fetch = async (url, init) => {
      if (init?.method === 'POST') window.fixturePosts.push(JSON.parse(init.body))
      return Response.json(String(url).includes('.models') ? catalog : { runs: [run], selected: run })
    }
  })
  await page.addScriptTag({ path: resolve(import.meta.dirname, '../src/client.js') })
  await page.evaluate(() => {
    const slots = { inject: (_, fn) => fn(), register: ({ name }, component) => {
      if (name === 'sidebar.right.pane.tab') window.Pane = component
    } }
    const ctx = { effect: (fn) => fn(), slots, inject: (deps, fn) => {
      if (deps.includes('sidebarRightTabs')) fn({ ...ctx,
        sidebarRightTabs: { register: () => {} }, sidebarRight: {} })
    } }
    window.plugin.factory(() => window.React).apply(ctx)
    window.ReactDOM.createRoot(document.getElementById('root')).render(
      window.React.createElement(window.Pane, { sessionId: 'captain' }),
    )
  })
  const member = '[data-dag-member="impl"]'
  const qa = '[data-dag-member="qa"]'
  const trigger = ' .dtd-model-trigger'
  const input = ' .dtd-model-popup input'
  const option = ' .dtd-model-option'
  const scope = '[aria-label="Agent 模板与执行实例"]'
  await page.waitForSelector(member + trigger)
  const title = (row) => page.$eval(row + trigger, (el) => el.title)
  const options = (row) => page.$$eval(row + option, (els) => els.map((el) => el.dataset.dagModelOption))
  await page.waitForFunction((row) => document.querySelector(row + ' .dtd-model-trigger')?.title === 'Old', {}, member)
  const summary = await page.$eval('[data-dag-plan-summary]', (el) => ({
    text: el.textContent, fits: el.scrollWidth <= el.clientWidth + 1,
  }))
  assert.match(summary.text, /实现 10 票.*未安排独立验收.*自动命令 0 条.*无需人工签收/)
  assert.ok(summary.fits, 'the approval summary wraps inside a 355px sidebar')
  // The sticky action bar may cover the first model row at short viewport heights.
  await page.$eval(member + trigger, (el) => el.scrollIntoView({ block: 'center' }))
  await page.click(member + trigger)
  assert.equal(await page.$eval(member + input, (el) => el === document.activeElement), true)
  await page.type(member + input, 'zzz')
  assert.equal(await page.$eval(member + ' [role=status]', (el) => el.textContent), '没有匹配的模型')
  assert.equal(await title(member), 'Old')
  await page.keyboard.press('Escape')
  assert.equal(await page.$(member + input), null)
  assert.equal(await page.$eval(member + trigger, (el) => el === document.activeElement), true)
  await page.click(member + trigger)
  const popupBounds = await page.$eval(member + ' .dtd-model-popup', (el) => {
    const bounds = el.getBoundingClientRect(), sidebar = document.querySelector('#root').getBoundingClientRect()
    return { left: bounds.left >= sidebar.left, right: bounds.right <= sidebar.right }
  })
  assert.deepEqual(popupBounds, { left: true, right: true }, 'popup stays in a narrow sidebar')
  await page.type(member + input, 'opus55')
  assert.deepEqual(await options(member), ['["routing-group","opus-latest"]'], 'an ordered subsequence matches')
  await page.click(member + input, { clickCount: 3 })
  await page.type(member + input, 'ROUTING-GROUP 5.5')
  assert.deepEqual(await options(member), ['["routing-group","opus-latest"]'])
  if (process.env.DSH_TEST_MODEL_SEARCH_SCREENSHOT)
    await (await page.$(scope)).screenshot({ path: process.env.DSH_TEST_MODEL_SEARCH_SCREENSHOT })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await title(member), 'Opus 5.5')
  assert.equal(await page.$eval(member + ' select', (el) => el.value), 'high', 'a supported effort survives a model change')
  assert.match(await title(qa), /legacy\/saved-route/)
  await page.waitForSelector(member + input, { hidden: true })
  await page.$eval(qa + trigger, (el) => el.scrollIntoView({ block: 'center' }))
  await page.click(qa + trigger)
  await page.waitForSelector(qa + input)
  assert.ok((await options(qa)).includes('["legacy","saved-route"]'), 'an absent saved route is kept in the list')
  await page.click('input[aria-label="全选成员"]')
  const bulk = '.dtd-member-head'
  await page.click(bulk + trigger)
  await page.waitForSelector(bulk + input)
  await page.type(bulk + input, 'GeMiNi-v3')
  assert.deepEqual(await options(bulk), ['["routing-group","gemini-v3"]'])
  await page.click(bulk + option)
  assert.equal(await title(member), 'Gemini')
  assert.equal(await title(qa), 'Gemini')
  await page.click(member + trigger)
  await page.type(member + input, '宿主默认')
  await page.keyboard.press('Enter')
  assert.equal(await title(member), '宿主默认')
  assert.equal(await title(qa), 'Gemini')
  await page.click(member + trigger)
  await page.type(member + input, 'Old')
  await page.click(member + option)
  await page.select(member + ' select', 'high')
  const toggle = member + ' [data-dag-member-tasks]'
  await page.waitForSelector(member + input, { hidden: true })
  const a = '[data-dag-ticket-route="A"]', a2 = '[data-dag-ticket-route="A2"]', a3 = '[data-dag-ticket-route="A3"]'
  const effort = ' .dtd-route select'
  await page.waitForSelector(a)
  assert.equal(await page.$$eval('[data-dag-ticket-route]', (rows) => rows.length), 10)
  assert.equal(await title(a), 'Old')
  assert.equal(await page.$eval(a + effort, (el) => el.value), 'high')
  async function choose(row, name) {
    await page.$eval(row + trigger, (el) => el.scrollIntoView({ block: 'center' }))
    await page.click(row + trigger)
    await page.waitForSelector(row + input)
    await page.type(row + input, name)
    await page.click(row + option)
    await page.waitForSelector(row + input, { hidden: true })
  }
  await choose(a, 'Gemini')
  assert.equal(await title(a), 'Gemini')
  assert.equal(await page.$eval(a + effort, (el) => el.value), '')
  assert.match(await page.$eval(scope, (el) => el.textContent), /A：新模型不支持原思考强度/)
  await choose(a2, 'Opus 5.5')
  await page.select(a2 + effort, 'low')
  await page.click(a2 + ' .dtd-ticket-clear')
  assert.equal(await title(a2), 'Old')
  assert.equal(await page.$eval(a2 + effort, (el) => el.value), 'high')
  await choose(a3, 'Opus 5.5')
  await page.select(a3 + effort, 'low')
  await page.$eval(toggle, (el) => el.scrollIntoView({ block: 'center' }))
  await page.click(toggle)
  await page.click(toggle)
  assert.equal(await title(a), 'Gemini', 'collapse does not discard overrides')
  assert.equal(await title(member), 'Old', 'a ticket override never changes the member')
  if (process.env.DSH_TEST_TICKET_MODEL_SCREENSHOT) {
    await page.setViewport({ width: 1280, height: 1000 })
    await page.$eval('#root', (el) => { el.style.width = '860px' })
    await (await page.$(scope)).screenshot({ path: process.env.DSH_TEST_TICKET_MODEL_SCREENSHOT })
  }
  assert.equal(await page.evaluate(() => window.fixturePosts.length), 0, 'no draft selection starts or sends the plan')
  assert.deepEqual(await page.$eval('[aria-label="执行前计划审查"]', (el) => ({
    field: !!el.querySelector('[aria-label="同时运行工单数"], [aria-label="并行"], input[type="number"]'),
    copy: /最多同时|同时运行工单数|成员是角色模板/.test(el.textContent),
  })), { field: false, copy: false }, 'the review has no concurrency field, card or summary')
  await page.evaluate(() => [...document.querySelectorAll('button')].find((el) => el.textContent === '确认并启动').click())
  const posts = await page.evaluate(() => window.fixturePosts)
  assert.equal(posts.length, 1)
  assert.equal(Object.hasOwn(posts[0], 'maxWorkers'), false, 'approval never overrides concurrency')
  const get = (id) => posts[0].choices.find((c) => c.id === id)
  assert.deepEqual(get('A'), { id: 'A', agent: 'impl', provider: 'routing-group', model: 'gemini-v3', reasoningEffort: '' })
  assert.deepEqual(get('A2'), { id: 'A2', agent: 'impl', provider: 'acme', model: 'old-1', reasoningEffort: 'high' })
  assert.deepEqual(get('A3'), { id: 'A3', agent: 'impl', provider: 'routing-group', model: 'opus-latest', reasoningEffort: 'low' })
  assert.deepEqual(posts[0].memberDefaults, [{ agent: 'impl', provider: 'acme', model: 'old-1', reasoningEffort: 'high' }])
})

test('Chrome: fuzzy-search preset Agent models in the settings page', {
  skip: !(chrome && driver && reactRoot) && 'Set DSH_TEST_CHROME, DSH_TEST_PUPPETEER and DSH_TEST_REACT_UMD_ROOT',
  timeout: 45000,
}, async (t) => {
  const puppeteer = (await import(pathToFileURL(resolve(driver)).href)).default
  const browser = await puppeteer.launch({
    executablePath: chrome, headless: true,
    args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  // Render the real 「预设 Agent」 page with a fixed config snapshot and catalog; nothing is saved.
  await page.setViewport({ width: 1280, height: 1000 })
  await page.setContent('<div id="root" style="width:900px;padding:1rem"></div>')
  await page.addScriptTag({ path: join(reactRoot, 'react/umd/react.production.min.js') })
  await page.addScriptTag({ path: join(reactRoot, 'react-dom/umd/react-dom.production.min.js') })
  await page.evaluate(() => {
    window.__ModuleLoader__ = { load: (definition) => { window.plugin = definition } }
    const efforts = [{ id: 'high', name: 'High' }]
    const catalog = { providers: [
      { id: 'deepseek', name: 'DeepSeek', models: [
        { id: 'deepseek-v4.1-pro', name: 'DeepSeek-V4.1-Pro', efforts },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', efforts },
        ...Array.from({ length: 40 }, (_, i) => ({ id: 'extra-' + i, name: 'Extra ' + i, efforts: [] }))] },
      { id: 'magpie', name: 'Magpie', models: [
        { id: 'claude-opus-4.5', name: 'Claude Opus 4.5', efforts },
        { id: 'claude-opus-5.5', name: 'Claude Opus 5.5 · Claude Code', efforts },
        { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image', efforts: [] },
        { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', efforts } ] },
      { id: 'magpie-responses', name: 'Magpie · Responses', models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol · ChatGPT', efforts }] },
    ], failures: [] }
    const agents = {
      arch: { name: '架构', instructions: 'Design.', provider: 'deepseek', model: 'deepseek-v4.1-pro', reasoningEffort: 'high',
        fallbackModels: [{ provider: 'magpie', model: 'gpt-6.2-sol', reasoningEffort: '' },
          { provider: 'legacy', model: 'gone-1', reasoningEffort: '' }], maxConcurrent: 0 },
      impl: { name: '实现者', instructions: 'Build.', provider: '', model: '', reasoningEffort: '', maxConcurrent: 0 },
    }
    const config = { status: 'ready', revision: 1, writable: true, value: { agents } }
    window.fixturePosts = []
    window.fetch = async (url, init) => {
      if (init?.method === 'POST') window.fixturePosts.push(JSON.parse(init.body))
      return Response.json(String(url).includes('.models') ? catalog : { runs: [] })
    }
    window.form = { getSnapshot: () => config, subscribe: () => () => {}, mutate: async () => false }
  })
  await page.addScriptTag({ path: resolve(import.meta.dirname, '../src/client.js') })
  await page.evaluate(() => {
    const slots = { inject: (_, fn) => fn(), register: (meta, component) => {
      if (meta.name === 'plugins.bundle.config') window.Page = { meta, component }
    } }
    const ctx = { effect: (fn) => fn(), slots, inject: (deps, fn) => {
      if (deps.includes('configForms')) fn({ ...ctx, configForms: { get: () => window.form } })
    } }
    window.plugin.factory(() => window.React).apply(ctx)
    window.ReactDOM.createRoot(document.getElementById('root')).render(
      window.React.createElement(window.Page.component, window.Page.meta.inject()),
    )
  })
  const arch = '[data-dag-preset="arch"]'
  await page.waitForSelector(arch)
  await page.evaluate((card) => [...document.querySelectorAll(card + ' button')].find((el) => el.textContent === '编辑').click(), arch)
  const primary = arch + ' .dtd-model-field'
  const fallback = (i) => arch + ` [data-dag-fallback="${i}"]`
  const trigger = ' .dtd-model-trigger'
  const input = ' .dtd-model-popup input'
  const option = ' .dtd-model-option'
  await page.waitForFunction((sel) => document.querySelector(sel)?.title === 'DeepSeek-V4.1-Pro', {}, primary + trigger)
  const title = (scope) => page.$eval(scope + trigger, (el) => el.title)
  const options = (scope) => page.$$eval(scope + option, (els) => els.map((el) => el.dataset.dagModelOption))
  assert.equal(await page.$(arch + ' label .dtd-model-search'), null, 'no picker sits inside a <label>')
  // The searchable trigger lines up with the 「推理强度」 select beside it.
  const align = (scope, effort) => page.evaluate((t, e) => {
    const a = document.querySelector(t), b = document.querySelector(e)
    const [ra, rb] = [a.getBoundingClientRect(), b.getBoundingClientRect()]
    return { top: Math.abs(ra.top - rb.top) <= 1, height: Math.abs(ra.height - rb.height) <= 1,
      font: getComputedStyle(a).fontSize === getComputedStyle(b).fontSize }
  }, scope + trigger, effort)
  const aligned = { top: true, height: true, font: true }
  assert.deepEqual(await align(primary, arch + ' select[aria-label="arch 的推理强度"]'), aligned)
  assert.deepEqual(await align(fallback(0), fallback(0) + ' select'), aligned)
  // The popup opens under its trigger, inside the panel, above later rows, without page overflow.
  const contained = (scope) => page.evaluate((s) => {
    const popup = document.querySelector(s + ' .dtd-model-popup').getBoundingClientRect()
    const button = document.querySelector(s + ' .dtd-model-trigger').getBoundingClientRect()
    const panel = document.querySelector('.dtd-panel').getBoundingClientRect()
    const hit = document.elementFromPoint(popup.left + popup.width / 2, popup.bottom - 4)
    return { start: Math.abs(popup.left - button.left) <= 1, below: popup.top >= button.bottom,
      inside: popup.left >= panel.left - 1 && popup.right <= panel.right + 1,
      top: !!hit?.closest(s + ' .dtd-model-popup'),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }
  }, scope)
  const fits = { start: true, below: true, inside: true, top: true, overflow: false }
  const open = async (scope) => {
    await page.$eval(scope + trigger, (el) => el.scrollIntoView({ block: 'start' }))
    await page.click(scope + trigger)
    await page.waitForSelector(scope + input)
  }

  await open(primary)
  assert.equal(await page.$eval(primary + input, (el) => el === document.activeElement), true)
  assert.deepEqual(await contained(primary), fits)
  await page.type(primary + input, 'opus55')
  assert.deepEqual(await options(primary), ['["magpie","claude-opus-5.5"]'])
  await page.click(primary + input, { clickCount: 3 })
  await page.type(primary + input, 'gpt62')
  assert.deepEqual(await options(primary), ['["magpie","gpt-6.2-sol"]', '["magpie-responses","gpt-6.2-sol"]'])
  await page.click(primary + input, { clickCount: 3 })
  await page.type(primary + input, 'ＦＬＡＳＨ')
  assert.deepEqual(await options(primary), ['["magpie","gemini-3.1-flash-image"]', '["deepseek","deepseek-v4.1-flash"]'],
    'the closer match ranks first, and its provider group moves up')
  assert.deepEqual(await page.$$eval(primary + ' .dtd-model-provider', (els) => els.map((el) => el.textContent)), ['Magpie', 'DeepSeek'])
  if (process.env.DSH_TEST_PRESET_MODEL_SCREENSHOT)
    await (await page.$(arch)).screenshot({ path: process.env.DSH_TEST_PRESET_MODEL_SCREENSHOT })
  // Clicks on a provider heading or the popup padding keep it open.
  await page.click(primary + ' .dtd-model-provider')
  await page.evaluate((s) => {
    const box = document.querySelector(s).getBoundingClientRect()
    return { x: box.left + 2, y: box.top + 2 }
  }, primary + ' .dtd-model-popup').then(({ x, y }) => page.mouse.click(x, y))
  assert.ok(await page.$(primary + input), 'the popup stays open')
  await page.click(primary + input, { clickCount: 3 })
  await page.type(primary + input, 'zzz')
  assert.equal(await page.$eval(primary + ' [role=status]', (el) => el.textContent), '没有匹配的模型')
  await page.click(primary + ' [role=status]')
  assert.ok(await page.$(primary + input), 'clicking the empty state keeps the popup open')
  await page.keyboard.press('Escape')
  assert.equal(await page.$(primary + input), null)
  assert.equal(await page.$eval(primary + trigger, (el) => el === document.activeElement), true)
  await page.click(primary + trigger)
  await page.type(primary + input, 'ds41f')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await title(primary), 'DeepSeek-V4.1-Flash')

  await open(fallback(0))
  assert.deepEqual(await contained(fallback(0)), fits)
  await page.type(fallback(0) + input, '请选')
  assert.deepEqual(await options(fallback(0)), [''])
  await page.click(fallback(0) + input, { clickCount: 3 })
  await page.type(fallback(0) + input, 'magpie opus45')
  await page.keyboard.press('Enter')
  assert.equal(await title(fallback(0)), 'Claude Opus 4.5')
  await open(fallback(1))
  await page.type(fallback(1) + input, 'lgcy gone')
  assert.deepEqual(await options(fallback(1)), ['["legacy","gone-1"]'], 'a saved route the catalog lacks stays findable')
  await page.keyboard.press('Escape')

  // A narrow settings column keeps both popups inside the panel.
  await page.setViewport({ width: 400, height: 900 })
  await page.$eval('#root', (el) => { el.style.width = '355px'; el.style.padding = '0' })
  for (const scope of [primary, fallback(0)]) {
    await open(scope)
    assert.deepEqual(await contained(scope), fits, scope)
    if (scope === primary && process.env.DSH_TEST_PRESET_MODEL_NARROW_SCREENSHOT)
      await (await page.$(arch)).screenshot({ path: process.env.DSH_TEST_PRESET_MODEL_NARROW_SCREENSHOT })
    await page.keyboard.press('Escape')
  }
  assert.equal(await page.evaluate(() => window.fixturePosts.length), 0, 'searching never saves')
})
