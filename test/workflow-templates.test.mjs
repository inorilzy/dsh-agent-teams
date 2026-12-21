import test from 'node:test'
import assert from 'node:assert/strict'
import { draftWorkflow, parseTemplateCommand } from '../src/workflow-templates.mjs'
import { normalizeManifest } from '../src/store.mjs'

test('opt-in templates produce a deterministic chain of records followed by read-only acceptance', () => {
  for (const [template, ids] of [
    ['feature', ['design', 'implement', 'review', 'acceptance']],
    ['fix', ['reproduce', 'fix', 'regression']],
    ['refactor', ['baseline', 'batch-1', 'batch-2', 'full']],
  ]) {
    const args = { template, spec_id: 'login-v2', goal: '登录模块\n保留兼容性',
      ...(template === 'refactor' ? { batches: ['Session storage', 'Token validation'] } : {}) }
    const manifest = draftWorkflow(args)
    assert.deepEqual(manifest, draftWorkflow(args))
    assert.equal(Object.hasOwn(manifest, 'max_workers'), false)
    assert.equal(Object.hasOwn(manifest, 'maxWorkers'), false)
    assert.equal(manifest.checks, undefined)
    assert.equal(manifest.reviewGate, undefined)
    assert.deepEqual(manifest.tickets.map(t => t.id), ids)
    for (const [i, ticket] of manifest.tickets.entries()) {
      assert.deepEqual(ticket.dependsOn ?? ticket.depends_on, i > 0 ? [ids[i - 1]] : [])
    }
    const normalized = normalizeManifest(manifest)
    assert.deepEqual(normalized.tickets.map(t => t.id), ids)
    for (const [i, ticket] of normalized.tickets.entries()) {
      assert.deepEqual(ticket.dependsOn, i > 0 ? [ids[i - 1]] : [])
      assert.ok(ticket.prompt.includes(args.goal))
      if (i === ids.length - 1) {
        assert.equal(manifest.tickets[i].finalVerifier, true)
        assert.equal(ticket.files, undefined)
        assert.match(ticket.prompt, /structured verification receipt/)
        assert.doesNotMatch(ticket.prompt, /Commit a concise stage record/)
      } else {
        assert.ok(ticket.prompt.includes('.agent-teams/login-v2/' + ticket.id + '.md'))
      }
      assert.equal(ticket.agent, undefined)
    }
    if (template === 'refactor') {
      assert.match(normalized.tickets[1].prompt, /Session storage/)
      assert.doesNotMatch(normalized.tickets[1].prompt, /Token validation/)
      assert.match(normalized.tickets[2].prompt, /Token validation/)
    }
  }
})

test('invalid templates and unsafe/bad input are rejected without falling back to an ordinary plan', () => {
  const good = { template: 'refactor', spec_id: 'login', goal: 'refactor login', batches: ['session'] }
  for (const template of ['typo', 'constructor', '__proto__', ['fix']]) {
    assert.throws(() => draftWorkflow({ ...good, template }), /Unknown workflow/)
  }
  for (const spec_id of ['../a', '.', 'aux', 'com1', '-x', 'C:\\tmp', 'a\n']) {
    assert.throws(() => draftWorkflow({ ...good, spec_id }), /portable slug/)
  }
  for (const batches of [[], undefined, 'session', [' '], ['x', ' x '], Array(1), Array(9).fill('x')]) {
    assert.throws(() => draftWorkflow({ ...good, batches }), /batches|batch scopes/)
  }
  assert.throws(() => draftWorkflow({ ...good, template: 'fix' }), /only supported/)
  for (const goal of ['', 'a\0b', 'x'.repeat(8001)]) assert.throws(() => draftWorkflow({ ...good, goal }), /goal/)
  assert.equal(parseTemplateCommand('templates are nice'), undefined)
  assert.deepEqual(parseTemplateCommand('template fix login\nafter reconnect'), { template: 'fix', goal: 'login\nafter reconnect' })
  for (const input of ['template', 'template fix', 'template wrong login'])
    assert.match(parseTemplateCommand(input).error, /Usage/)
})

test('template drafts omit max_workers by default while preserving caller-provided max_workers and stage order', () => {
  const draft = draftWorkflow({ template: 'feature', spec_id: 'custom-cap', goal: 'Add feature' })
  assert.equal(Object.hasOwn(draft, 'max_workers'), false)
  assert.equal(Object.hasOwn(draft, 'maxWorkers'), false)

  const withCap = { ...draft, max_workers: 3 }
  const normalized = normalizeManifest(withCap)
  assert.equal(withCap.max_workers, 3)
  assert.equal(normalized.maxWorkers, 3)
  assert.deepEqual(
    normalized.tickets.map(t => [t.id, t.dependsOn]),
    [
      ['design', []],
      ['implement', ['design']],
      ['review', ['implement']],
      ['acceptance', ['review']],
    ],
  )
})
