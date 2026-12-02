import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { mountDashboard, readRunEvents } from '../src/dashboard.mjs'

test('a cursor backfills bounded durable events and rejects the wrong ledger or anchor', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dashboard-events-')), file = join(root, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const keys = { runId: 'r', parentId: 'captain' }
  db.init({ ...keys, repo: { root, commonDir: root }, ref: 'ref', baseSha: 'base', policyHash: 'policy',
    manifest: normalizeManifest({ specId: 's', tickets: [{ id: 'A', title: 'A' }] }) })
  const start = readRunEvents(file, keys, null).cursor
  db.hold('private diagnostic must not be part of event metadata')
  db.setMode('active')
  const first = readRunEvents(file, keys, start, 1)
  assert.equal(first.events.length, 1)
  assert.equal(first.more, true)
  assert.equal(Object.hasOwn(first.events[0], 'message'), false)
  const second = readRunEvents(file, keys, first.cursor, 1)
  assert.ok(second.cursor.seq > first.cursor.seq)
  assert.equal(second.more, false)
  assert.deepEqual(readRunEvents(file, keys, second.cursor).events, [])
  assert.equal(readRunEvents(file, keys, { ...first.cursor, id: 'wrong anchor' }).reset, true)
  assert.throws(() => readRunEvents(file, { ...keys, parentId: 'other' }, start), /Mismatched/)
  let get
  const entry = { ...keys, file, key: 'a'.repeat(64) }
  mountDashboard({ connection: { fetch: { register: route => { get = route.fetch } } } }, {
    entries: parent => parent && parent !== keys.parentId ? [] : [entry],
  }, {})
  const req = parent => new Request('http://localhost/api/agent-teams.dashboard?key='+entry.key+
    '&after='+start.seq+'&anchor='+start.id+'&parent='+parent)
  assert.equal((await get(req('other'))).status,404)
  const response = await get(req('captain'))
  assert.equal(response.status,200)
  assert.equal((await response.json()).events.length,2)
})
