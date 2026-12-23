import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { normalizeManifest } from '../src/store.mjs'
import { importTickets, writeback } from '../src/tracker.mjs'

const win = process.platform === 'win32'
const api = 'https://api.github.com/repos/o/r'
const issue = (number, title, body = '', state = 'open') => ({
  number,
  title,
  body,
  state,
  html_url: 'https://github.com/o/r/issues/' + number,
  repository_url: api,
})

function fakeGh({ parent, children, blockedBy = {} }) {
  return async (_cwd, args) => {
    const path = args.find((a) => a.startsWith('repos/'))
    const notFound = () => Object.assign(new Error('gh api failed: HTTP 404'), { notFound: true })
    if (args[0] === 'repo') return { nameWithOwner: 'o/r' }
    if (path === 'repos/o/r/issues/' + parent.number) return parent
    if (path?.startsWith('repos/o/r/issues/' + parent.number + '/sub_issues')) return [children]
    const dep = /^repos\/o\/r\/issues\/(\d+)\/dependencies\/blocked_by/.exec(path ?? '')
    if (dep) return blockedBy[dep[1]] ?? []
    throw notFound()
  }
}

async function scratch(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'dag-b5-tracker-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true })
    await writeFile(join(root, name), text)
  }
  return root
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

async function ghFixture(t, scriptBody) {
  const root = await mkdtemp(join(tmpdir(), 'dag-b5-wb-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const cwd = join(root, 'checkout')
  const bin = join(root, 'bin')
  const logFile = join(root, 'calls.jsonl')
  const implFile = join(root, 'gh-shim.mjs')
  await mkdir(cwd)
  await mkdir(bin)
  await writeFile(
    implFile,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n")`,
      scriptBody,
    ].join('\n') + '\n',
  )
  const wrapper = join(bin, 'gh')
  await writeFile(wrapper, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(implFile)} "$@"\n`, { mode: 0o755 })
  await chmod(wrapper, 0o755)
  const previousPath = process.env.PATH
  t.after(() => {
    process.env.PATH = previousPath
  })
  const readCalls = async () => {
    try {
      const raw = await readFile(logFile, 'utf8')
      return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }
  return { cwd, bin, readCalls }
}

test('GitHub import avoids reserved captain tag IDs (case-insensitive) while preserving normal tags', async () => {
  for (const tag of ['captain', 'Captain', 'CAPTAIN']) {
    const out = await importTickets({
      cwd: '/repo',
      spec: '#1',
      gh: fakeGh({
        parent: issue(1, 'Spec'),
        children: [
          issue(2, '[' + tag + '] Coordinator work', '- [ ] done'),
          issue(3, '[T02] Dependent work', 'Blocked by: #2\n\n- [ ] works'),
        ],
      }),
    })
    assert.deepEqual(
      out.manifest.tickets.map((t) => [t.id, t.title, t.depends_on]),
      [
        [tag + '-ticket', 'Coordinator work', []],
        ['T02', 'Dependent work', [tag + '-ticket']],
      ],
    )
    assert.ok(out.manifest.tickets.every((t) => t.id.toLowerCase() !== 'captain'))
    normalizeManifest(out.manifest)
  }

  // Tag-only title keeps fallback title while avoiding reserved ID.
  const onlyTag = await importTickets({
    cwd: '/repo',
    spec: '#1',
    gh: fakeGh({ parent: issue(1, 'Spec'), children: [issue(2, '[CAPTAIN]', '- [ ] ok')] }),
  })
  assert.deepEqual(onlyTag.manifest.tickets.map((t) => [t.id, t.title]), [['CAPTAIN-ticket', '[CAPTAIN]']])
  normalizeManifest(onlyTag.manifest)

  // Normal and prefixed/suffixed tags remain unchanged.
  const normal = await importTickets({
    cwd: '/repo',
    spec: '#1',
    gh: fakeGh({
      parent: issue(1, 'Spec'),
      children: [
        issue(2, '[T01] Normal'),
        issue(3, '[captain-1] Prefixed'),
        issue(4, '[my-captain] Suffixed'),
      ],
    }),
  })
  assert.deepEqual(
    normal.manifest.tickets.map((t) => t.id),
    ['T01', 'captain-1', 'my-captain'],
  )
  normalizeManifest(normal.manifest)
})

test('assignIds falls back to gh-<N> when suffixed captain tag collides with another tag or variant', async () => {
  const collideWithExplicit = await importTickets({
    cwd: '/repo',
    spec: '#1',
    gh: fakeGh({
      parent: issue(1, 'Spec'),
      children: [issue(2, '[captain] First'), issue(3, '[captain-ticket] Second')],
    }),
  })
  assert.deepEqual(
    collideWithExplicit.manifest.tickets.map((t) => t.id),
    ['gh-2', 'gh-3'],
  )

  const collideCase = await importTickets({
    cwd: '/repo',
    spec: '#1',
    gh: fakeGh({
      parent: issue(1, 'Spec'),
      children: [issue(2, '[captain] Lower'), issue(3, '[Captain] Title')],
    }),
  })
  assert.deepEqual(
    collideCase.manifest.tickets.map((t) => t.id),
    ['gh-2', 'gh-3'],
  )
})

test('local .scratch import avoids reserved captain tag IDs and keeps valid dependencies', async (t) => {
  const root = await scratch(t, {
    '.scratch/cap/spec.md': '# Cap spec',
    '.scratch/cap/issues/01-lead.md': '# 01: [Captain] Lead task\n\n**Blocked by:** None\n\n- [ ] ok\n',
    '.scratch/cap/issues/02-follow.md': '# 02: [T02] Follow up\n\n**Blocked by:** 01\n\n- [ ] ok\n',
  })
  const out = await importTickets({ cwd: root, spec: '.scratch/cap' })
  assert.deepEqual(
    out.manifest.tickets.map((x) => [x.id, x.title, x.depends_on]),
    [
      ['Captain-ticket', 'Lead task', []],
      ['T02', 'Follow up', ['Captain-ticket']],
    ],
  )
  assert.ok(out.manifest.tickets.every((x) => x.id.toLowerCase() !== 'captain'))
  normalizeManifest(out.manifest)
})

test('writeback exposes commentResult and closeFailed metadata when close fails after comment succeeds', async () => {
  const source = { kind: 'github', repo: 'o/r', number: 42 }
  const base = { cwd: '/repo', source, mode: 'close', runId: 'r1', ref: 'refs/heads/integration/r1', landedSha: 'deadbeef' }

  const calls = []
  const closeError = new Error('gh issue close failed: HTTP 403')
  const commentUrl = 'https://github.com/o/r/issues/42#issuecomment-777'
  const gh = async (_cwd, args) => {
    calls.push(args.slice(0, 2))
    if (args[1] === 'comment') return commentUrl
    if (args[1] === 'close') throw closeError
    throw new Error('unexpected')
  }

  let caught
  try {
    await writeback({ ...base, gh })
  } catch (err) {
    caught = err
  }
  assert.equal(caught, closeError)
  assert.equal(caught.closeFailed, true)
  assert.equal(caught.commentResult, commentUrl)
  assert.equal(caught.target, 'o/r#42')
  assert.deepEqual(calls, [['issue', 'comment'], ['issue', 'close']])

  // Comment failure must not set closeFailed or commentResult and must not call close.
  const commentCalls = []
  const commentError = new Error('gh issue comment failed: HTTP 500')
  let caughtComment
  try {
    await writeback({
      ...base,
      gh: async (_cwd, args) => {
        commentCalls.push(args.slice(0, 2))
        throw commentError
      },
    })
  } catch (err) {
    caughtComment = err
  }
  assert.equal(caughtComment, commentError)
  assert.equal(caughtComment.closeFailed, undefined)
  assert.equal(caughtComment.commentResult, undefined)
  assert.deepEqual(commentCalls, [['issue', 'comment']])

  // Empty comment stdout is preserved faithfully when close fails.
  let caughtEmpty
  try {
    await writeback({
      ...base,
      gh: async (_cwd, args) => {
        if (args[1] === 'comment') return ''
        throw new Error('gh issue close failed: boom')
      },
    })
  } catch (err) {
    caughtEmpty = err
  }
  assert.equal(caughtEmpty.closeFailed, true)
  assert.equal(caughtEmpty.commentResult, '')
  assert.equal(caughtEmpty.target, 'o/r#42')

  // Disabled modes and local tickets stay skipped with unchanged return shapes.
  assert.deepEqual(await writeback({ ...base, mode: 'off', gh }), { status: 'skipped', reason: 'writeback is disabled' })
  assert.deepEqual(await writeback({ ...base, source: { kind: 'local', path: 'x' }, gh }), { status: 'skipped', reason: 'not a GitHub ticket' })

  // Non-Error thrown on close is wrapped into an Error carrying the same metadata.
  let caughtNonError
  try {
    await writeback({
      ...base,
      gh: async (_cwd, args) => {
        if (args[1] === 'comment') return 'Posted comment'
        throw 'close string failure'
      },
    })
  } catch (err) {
    caughtNonError = err
  }
  assert.ok(caughtNonError instanceof Error)
  assert.equal(caughtNonError.message, 'close string failure')
  assert.equal(caughtNonError.closeFailed, true)
  assert.equal(caughtNonError.commentResult, 'Posted comment')
  assert.equal(caughtNonError.target, 'o/r#42')
})

test('writeback default gh runner attaches plain-text commentResult and closeFailed on close failure', { skip: win }, async (t) => {
  const { cwd, bin, readCalls } = await ghFixture(
    t,
    [
      'const key = args.slice(0, 2).join(" ")',
      'if (key === "issue comment") {',
      '  process.stdout.write("https://github.com/o/r/issues/42#issuecomment-999\\n")',
      '  process.exit(0)',
      '}',
      'if (key === "issue close") {',
      '  process.stderr.write("HTTP 403: Forbidden\\n")',
      '  process.exit(1)',
      '}',
      'process.exit(2)',
    ].join('\n'),
  )
  process.env.PATH = ['.', bin].join(delimiter)

  let caught
  try {
    await writeback({
      cwd,
      source: { kind: 'github', repo: 'o/r', number: 42 },
      mode: 'close',
      runId: 'b5-run',
      ref: 'refs/heads/integration/b5-run',
      landedSha: 'abcdef123456',
    })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error)
  assert.match(caught.message, /gh issue close failed: .*HTTP 403/)
  assert.equal(caught.closeFailed, true)
  assert.equal(caught.commentResult, 'https://github.com/o/r/issues/42#issuecomment-999')
  assert.equal(caught.target, 'o/r#42')
  assert.deepEqual(
    (await readCalls()).map((c) => c.slice(0, 2)),
    [['issue', 'comment'], ['issue', 'close']],
  )
})
