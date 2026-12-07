import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { artifactInbox, collectArtifacts, exportArtifact, prepareArtifactInbox } from '../src/artifacts.mjs'

test('evidence is attempt-bound, not consumable before integration, and survives staging removal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = join(root, 'state.sqlite')
  let db = new RunStore(state)
  try {
    db.init({ runId: 'r1', repo: { root, commonDir: root }, ref: 'r', baseSha: 'base',
      parentId: 'cap', policyHash: 'hash',
      manifest: normalizeManifest({ spec_id: 's', tickets: [{ id: 'A', title: 'A', produces: ['report'] }] }) })
    const row = db.claim('A', { baseSha: 'base', childId: 'child', branch: 'branch', path: root })
    const inbox = await prepareArtifactInbox(root, row)
    assert.notEqual(inbox, artifactInbox(root, { ...row, attempt: 2 }))
    await writeFile(join(inbox, 'evidence.json'), '{"pass":true}')
    const detail = JSON.stringify({ artifacts: [{ name: 'report', file: 'evidence.json' }] })
    const captured = await collectArtifacts(root, row, detail)
    const receipt = { attempt: row.attempt, childId: row.childId, sourceSha: 'candidate', message: 'verified', artifacts: captured }
    assert.equal(db.submitReceipt('A', 'stale', receipt), false)
    assert.equal(db.submitReceipt('A', row.lease, receipt), true)
    assert.deepEqual(db.integratedArtifacts(), [])
    assert.equal(db.intent('A', row.lease, { oldTip: 'base', sourceSha: 'candidate', candidateSha: 'landed' }), true)
    assert.equal(db.finish('A', row.lease, 'landed'), true)
    const [record] = db.integratedArtifacts()
    assert.equal(record.sha256, captured[0].sha256)
    await writeFile(join(inbox, 'evidence.json'), '{"pass":false}')
    db.close()
    db = new RunStore(state)
    const exported = await exportArtifact(root, db.artifact(record.artifactId))
    assert.equal(await readFile(exported.path, 'utf8'), '{"pass":true}')
    assert.equal(Object.hasOwn(exported, 'bytes'), false)
  } finally { db.close() }
})

test('cannot collect undeclared files, paths outside an attempt or unsupported data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const row = { id: 'A', lease: 'l', attempt: 1, produces: ['report'] }
  const folder = await prepareArtifactInbox(root, row)
  const collect = (name, file) => collectArtifacts(root, row, JSON.stringify({ artifacts: [{ name, file }] }))
  await assert.rejects(collect('undeclared', 'e.json'), /declared in produces/)
  await assert.rejects(collect('report', '../e.json'), /portable/)
  await assert.rejects(collect('report', 'e.html'), /media type/)
  await writeFile(join(folder, 'e.json'), 'not JSON')
  await assert.rejects(collect('report', 'e.json'), SyntaxError)
  await writeFile(join(folder, 'oversized.txt'), Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(collect('report', 'oversized.txt'), /1 MiB/)
})

function exportFixture(body = 'x'.repeat(1024 * 1024)) {
  const bytes = Buffer.from(body)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { artifactId: 'a'.repeat(64), name: 'report', relativePath: 'evidence.txt', mediaType: 'text/plain', sha256, size: bytes.length, bytes }
}

test('concurrent exports of one artifact all succeed and never see a partial file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (let round = 0; round < 10; round++) {
    const artifact = { ...exportFixture(String(round).repeat(1024 * 1024)), artifactId: round.toString(16).padStart(64, '0') }
    const results = await Promise.all(Array.from({ length: 5 }, () => exportArtifact(root, artifact)))
    for (const result of results) {
      assert.equal(result.path, results[0].path)
      assert.equal(Object.hasOwn(result, 'bytes'), false)
    }
    assert.equal(createHash('sha256').update(await readFile(results[0].path)).digest('hex'), artifact.sha256)
  }
  assert.deepEqual((await readdir(join(root, 'artifact-reads'))).filter((name) => name.startsWith('.tmp-')), [])
})

test('a damaged export left by a crash is repaired instead of failing forever', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const artifact = exportFixture('{"pass":true}')
  const first = await exportArtifact(root, artifact)
  await writeFile(first.path, '{"pa')
  const second = await exportArtifact(root, artifact)
  assert.equal(second.path, first.path)
  assert.equal(await readFile(second.path, 'utf8'), '{"pass":true}')
  await writeFile(first.path, '')
  assert.equal(await readFile((await exportArtifact(root, artifact)).path, 'utf8'), '{"pass":true}')
})

test('a stored artifact whose bytes do not match its hash is still refused', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(exportArtifact(root, { ...exportFixture('abc'), sha256: '0'.repeat(64) }), /hash does not match/)
})
