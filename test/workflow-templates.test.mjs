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
    assert.equal(manifest.checks, undefined)
    assert.equal(manifest.reviewGate, undefined)
    const normalized = normalizeManifest(manifest)
    assert.deepEqual(normalized.tickets.map(t => t.id), ids)
    assert.equal(normalized.maxWorkers, 1)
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
