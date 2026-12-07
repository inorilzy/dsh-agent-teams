import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { importTickets, mergeImportedManifest } from '../src/tracker.mjs'
import { normalizeManifest, RunStore } from '../src/store.mjs'
import { captureSpecSnapshot, fitSpecBody, manifestReplayKey, specSnapshotPrompt } from '../src/spec-snapshot.mjs'

test('local spec is frozen once per run and can be read from a reopened ledger', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dag-spec-snapshot-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'issues'))
  await writeFile(join(dir, 'issues', '01-first.md'), '# Task\nBody')
  const sourceRef = join(dir, 'spec.md')
  const original = '# Original\n\nExact requirement.\n'
  await writeFile(sourceRef, original)
  const read = () => importTickets({ cwd: dir, spec: dir })
  const imported = await read()
  const manifest = normalizeManifest(mergeImportedManifest(imported, {
    specSnapshot: captureSpecSnapshot('replacement', 'cannot override imported parent'),
  }))
  assert.equal(manifest.specSnapshot.body, original)
  assert.equal(manifest.specSnapshot.sourceRef, sourceRef)
  const file = join(dir, 'run.sqlite')
  let db = new RunStore(file)
  try {
    db.init({ runId: 'r1', repo: { root: dir, commonDir: join(dir, '.git') }, ref: 'refs/heads/integration/r1',
      parentId: 'cap', baseSha: 'a'.repeat(40), policyHash: 'policy', manifest })
  } finally { db.close() }
  await writeFile(sourceRef, '# Edited')
  db = new RunStore(file)
  try {
    const saved = db.meta().manifest
    assert.deepEqual(saved.specSnapshot, manifest.specSnapshot)
    assert.match(specSnapshotPrompt(saved.specSnapshot), /Exact requirement/)
    assert.doesNotMatch(specSnapshotPrompt(saved.specSnapshot), /# Edited/)
    const newRevision = normalizeManifest(mergeImportedManifest(await read()))
    assert.notEqual(manifestReplayKey(newRevision), manifestReplayKey(saved))
    assert.equal(manifestReplayKey({ ...saved, specSnapshot: {
      ...saved.specSnapshot, capturedAt: saved.specSnapshot.capturedAt + 1,
    } }), manifestReplayKey(saved))
  } finally { db.close() }
})

test('GitHub import preserves exact bytes and uses the issue URL only as provenance', async () => {
  let body = '# Requirement\n\nBefore'
  const read = () => importTickets({ cwd: '.', spec: 'https://github.com/o/r/issues/1',
    gh: async (_cwd, args) => {
      if (args.at(-1).includes('sub_issues')) return [[{ number: 2, state: 'open', title: 'Task' }]]
      if (args.at(-1).includes('blocked_by')) return []
      return { number: 1, title: 'Spec', body }
    },
  })
  const first = await read()
  body = '# Requirement\n\nAfter'
  const next = await read()
  assert.equal(first.manifest.spec_snapshot.body, '# Requirement\n\nBefore')
  assert.equal(first.manifest.spec_snapshot.sourceRef, 'https://github.com/o/r/issues/1')
  assert.notEqual(first.manifest.spec_snapshot.contentHash, next.manifest.spec_snapshot.contentHash)
  assert.doesNotMatch(first.manifest.tickets[0].prompt, /gh issue view/)
})

test('snapshots reject tampering and bound size; old manifests have no synthesized snapshot', () => {
  const base = { spec_id: 's', tickets: [{ id: 'A', title: 'A' }] }
  const snapshot = captureSpecSnapshot('spec.md', 'version one')
  assert.throws(() => normalizeManifest({ ...base, spec_snapshot: { ...snapshot, body: 'tampered' } }), /does not match/)
  assert.throws(() => captureSpecSnapshot('spec.md', '✓'.repeat(23000)), /64 KiB/)
  assert.equal(Object.hasOwn(normalizeManifest(base), 'specSnapshot'), false)
})

test('fitSpecBody leaves limit-sized text alone and truncates on a character boundary with a notice', () => {
  const exact = 'a'.repeat(64 * 1024)
  assert.deepEqual(fitSpecBody(exact), { body: exact, truncated: false, originalBytes: 64 * 1024 })
  for (const unit of ['汉', '✓', 'a', '😀']) {
    const text = unit.repeat(Math.ceil(70000 / Buffer.byteLength(unit, 'utf8')))
    const fit = fitSpecBody(text)
    assert.equal(fit.truncated, true)
    assert.equal(fit.originalBytes, Buffer.byteLength(text, 'utf8'))
    assert.ok(Buffer.byteLength(fit.body, 'utf8') <= 64 * 1024)
    assert.equal(fit.body.includes('\uFFFD'), false)
    assert.match(fit.body, /spec truncated by the plugin: kept the first \d+ of \d+ UTF-8 bytes/)
    assert.doesNotThrow(() => captureSpecSnapshot('spec.md', fit.body))
  }
})

test('importing a spec over 64 KiB (Chinese text) succeeds with a warning and a marked snapshot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dag-spec-big-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const big = '# 大需求\n\n' + '需求说明。'.repeat(8000)
  assert.ok(Buffer.byteLength(big, 'utf8') > 64 * 1024)
  await mkdir(join(dir, '.scratch', 'big', 'issues'), { recursive: true })
  await writeFile(join(dir, '.scratch', 'big', 'spec.md'), big)
  await writeFile(join(dir, '.scratch', 'big', 'issues', '01-a.md'),
    '# 01: A\n\n**What to build:** A\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n')
  const out = await importTickets({ cwd: dir, spec: '.scratch/big' })
  const snap = out.manifest.spec_snapshot
  assert.ok(Buffer.byteLength(snap.body, 'utf8') <= 64 * 1024)
  assert.ok(snap.body.startsWith('# 大需求'))
  assert.match(snap.body, /spec truncated by the plugin/)
  assert.ok(out.warnings.some((w) => /over the 64 KiB snapshot limit/.test(w)))
  assert.doesNotThrow(() => normalizeManifest(out.manifest))
  const small = await (async () => { await writeFile(join(dir, '.scratch', 'big', 'spec.md'), '# 小\n\nok'); return importTickets({ cwd: dir, spec: '.scratch/big' }) })()
  assert.equal(small.manifest.spec_snapshot.body, '# 小\n\nok')
  assert.equal(small.warnings.some((w) => /64 KiB/.test(w)), false)
})

test('GitHub import of an oversized issue body no longer fails', async () => {
  const body = '需'.repeat(30000)
  const out = await importTickets({ cwd: '.', spec: 'https://github.com/o/r/issues/1',
    gh: async (_cwd, args) => {
      if (args.at(-1).includes('sub_issues')) return [[{ number: 2, state: 'open', title: 'Task' }]]
      if (args.at(-1).includes('blocked_by')) return []
      return { number: 1, title: 'Spec', body }
    } })
  assert.match(out.manifest.spec_snapshot.body, /spec truncated by the plugin/)
  assert.ok(out.warnings.some((w) => /64 KiB/.test(w)))
})
