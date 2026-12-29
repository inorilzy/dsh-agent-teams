import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const id = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}'
const targetPattern = new RegExp('^refs/heads/integration/' + id + '$')
const ticketPattern = new RegExp('^ticket/' + id + '/' + id + '$')
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const maxOutput = 8 * 1024 * 1024

function verify(ok, message) {
  if (!ok) throw new Error(message)
}

function envForCheckout() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
  ])
    delete env[key]
  return env
}

function rootOf(repo) {
  const root = typeof repo === 'string' ? repo : repo?.root
  verify(typeof root === 'string' && root.length > 0, 'A Git checkout path is required')
  return root
}

// Passed identity checks, keyed by checkout and expected common directory. An
// entry is reused only while the checkout directory, its .git entry and any
// commondir redirect are the very same unmodified filesystem objects.
const verifiedIdentity = new Map()

async function identityPrint(root) {
  // Git itself keeps writing inside directories, so only their identity counts.
  const entry = (s) => [s.dev, s.ino, s.birthtimeNs, ...(s.isDirectory() ? [] : [s.mtimeNs, s.size])].join('.')
  try {
    const dotGit = join(root, '.git')
    const [dir, link] = await Promise.all([stat(root, { bigint: true }), lstat(dotGit, { bigint: true })])
    const parts = [dir.dev, dir.ino, dir.birthtimeNs, entry(link)]
    let admin = dotGit
    if (link.isFile()) {
      const text = await readFile(dotGit, 'utf8')
      parts.push(text)
      admin = resolve(root, text.replace(/^gitdir: */, '').trim())
      parts.push(entry(await stat(admin, { bigint: true })))
    } else if (!link.isDirectory()) return null
    const commondir = join(admin, 'commondir')
    try {
      parts.push(entry(await lstat(commondir, { bigint: true })), await readFile(commondir, 'utf8'))
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    return parts.join('|')
  } catch {
    // Unknown layout: never reuse a cached answer.
    return null
  }
}

// Persisted metadata identifies one repository, even if the original checkout
// path is subsequently replaced by another clone containing the very same SHAs.
async function checkIdentity(repo) {
  const root = rootOf(repo)
  const key = root + '\0' + repo.commonDir
  const print = await identityPrint(root)
  const known = verifiedIdentity.get(key)
  if (print !== null && known?.print === print) return known.check
  const check = (async () => {
    const actual = await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    verify((await realpath(actual)) === repo.commonDir, 'Git repository identity changed')
  })()
  if (print !== null) {
    verifiedIdentity.set(key, { print, check })
    check.catch(() => {
      if (verifiedIdentity.get(key)?.check === check) verifiedIdentity.delete(key)
    })
  }
  return check
}

// Absolute host git, keyed by PATH and PATHEXT. cwd is not part of the key: a
// checkout must not be able to change which git later commands run.
const gitPrograms = new Map()
export function gitProgram(env) {
  const key = (envValue(env, 'PATH') ?? '') + '\0' + (envValue(env, 'PATHEXT') ?? '')
  let found = gitPrograms.get(key)
  if (!found) {
    found = resolveProgram('git', null, env, { native: true })
    gitPrograms.set(key, found)
    found.catch(() => {
      if (gitPrograms.get(key) === found) gitPrograms.delete(key)
    })
  }
  return found
}

function git(repo, ...args) {
  return runGit(repo, args)
}

async function runGitOutput(repo, args, beforeStart) {
  if (typeof repo === 'object' && repo?.commonDir) await checkIdentity(repo)
  const env = envForCheckout()
  const program = await gitProgram(env)
  // No await between the coordinator's last admission check and starting Git.
  beforeStart?.()
  const { stdout, stderr } = await exec(program, args, {
    cwd: rootOf(repo),
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: maxOutput,
  })
  return { stdout: stdout.replace(/\r?\n$/, ''), stderr: stderr.replace(/\r?\n$/, '') }
}

async function runGit(repo, args, beforeStart) {
  return (await runGitOutput(repo, args, beforeStart)).stdout
}

async function exists(path) {
  try {
    return await lstat(path)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

async function optionalGit(repo, ...args) {
  try {
    return await git(repo, ...args)
  } catch (err) {
    if (err.code === 1) return null
    throw err
  }
}

// git worktree add writes .git/worktrees/<name>/commondir and then others try to
// read every sibling's commondir. Concurrent adds in the same repository race
// that file, especially on Windows ("No error") and macOS ("Undefined error: 0").
const worktreeAddLocks = new Map()
const worktreeAddAttempts = 4
let worktreeAddHook = null

/** Test-only: called inside the lock before each `git worktree add`. */
export function setWorktreeAddHook(hook) {
  worktreeAddHook = hook ?? null
}

function isCommondirRace(err) {
  const text = [err?.stderr, err?.message, err].filter(Boolean).join('\n')
  return /failed to read .*\bcommondir\b/i.test(text)
}

async function worktreeAddLockKey(repo) {
  const common =
    typeof repo === 'object' && repo?.commonDir
      ? repo.commonDir
      : await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  return pathKey(common)
}

async function withWorktreeAddLock(repo, fn) {
  const key = await worktreeAddLockKey(repo)
  const run = (worktreeAddLocks.get(key) ?? Promise.resolve()).then(fn, fn)
  worktreeAddLocks.set(key, run.then(() => {}, () => {}))
  return run
}

async function isRegisteredWorktree(repo, wt) {
  try {
    await checkoutInfo(repo, wt)
    return true
  } catch {
    return false
  }
}

// Windows may hold a temporary handle on a failed checkout. Do not report
// successful cleanup until the path is gone, and never recursively delete it.
async function removeIncompleteEntry(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      await operation()
      return
    } catch (error) {
      if (error.code === 'ENOENT') return
      if (process.platform !== 'win32' || attempt === 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error
      await sleep(50 * (attempt + 1))
    }
  }
}

async function abandonIncompleteWorktree(repo, wt) {
  if (await isRegisteredWorktree(repo, wt)) return false
  const st = await exists(wt)
  if (!st) return true
  if (!st.isDirectory() || st.isSymbolicLink()) return false
  const names = await readdir(wt)
  if (names.length > 1 || (names.length === 1 && names[0] !== '.git')) return false
  if (names.length === 1) {
    const gitfile = join(wt, '.git')
    // A lone gitfile is not proof that a worktree is ours or broken. Only
    // remove an ordinary gitfile pointing to this repository's admin area
    // when that registration is missing commondir.
    if (!(await exists(gitfile))?.isFile()) return false
    const target = /^gitdir: (.+)$/i.exec((await readFile(gitfile, 'utf8')).trim())?.[1]
    if (!target) return false
    const admin = resolve(wt, target)
    const common = (typeof repo === 'object' && repo?.commonDir) || (await repoInfo(rootOf(repo))).commonDir
    if ((await pathKey(dirname(admin))) !== (await pathKey(join(common, 'worktrees')))) return false
    if (await exists(join(admin, 'commondir'))) return false
    await removeIncompleteEntry(() => unlink(gitfile))
  }
  // If another process planted a file, rmdir refuses and retains its data.
  await removeIncompleteEntry(() => rmdir(wt))
  if (await exists(wt)) return false
  if (names.length === 1) await git(repo, 'worktree', 'prune')
  return true
}

// Git 2.36 added -z to worktree list. Its older line-oriented output cannot
// unambiguously represent every pathname or multi-line reason. Validate the
// record shape and registration count before any ownership/cleanup decision;
// fail closed rather than interpret an ambiguous old-Git listing.
export async function worktreePorcelain(repo) {
  try {
    return await git(repo, 'worktree', 'list', '--porcelain', '-z')
  } catch (err) {
    if (err.code !== 129) throw err
  }
  let out = await git(repo, 'worktree', 'list', '--porcelain')
  if (process.platform === 'win32') out = out.replace(/\r\n/g, '\n')
  const invalid = 'Ambiguous legacy worktree list; use Git 2.36+ for these worktrees'
  verify(out && !/[\r\0]/.test(out), invalid)
  const records = out.replace(/\n+$/, '').split('\n\n').map((record) => {
    const fields = record.split('\n')
    const [path, head, state, ...attributes] = fields
    verify(path?.startsWith('worktree ') && isAbsolute(path.slice(9)), invalid)
    if (head === 'bare') {
      verify(fields.length === 2, invalid)
    } else {
      verify(head?.startsWith('HEAD ') && oidPattern.test(head.slice(5)), invalid)
      verify(state === 'detached' || /^branch refs\/heads\/[^\s]+$/.test(state ?? ''), invalid)
      const flags = attributes.map((field) => /^(locked|prunable)(?: .*)?$/.exec(field)?.[1])
      verify(flags.every(Boolean) && new Set(flags).size === flags.length, invalid)
    }
    return fields.join('\0')
  })
  const commonDir = typeof repo === 'object' && repo?.commonDir
    ? repo.commonDir
    : (await repoInfo(rootOf(repo))).commonDir
  const registrations = await readdir(join(commonDir, 'worktrees'), { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return []
    throw err
  })
  verify(records.length === 1 + registrations.filter((entry) => entry.isDirectory()).length, invalid)
  return records.join('\0\0') + '\0\0'
}

function parseWorktreeList(out) {
  const records = []
  let rec = { path: '', branch: '', prunable: false }
  const flush = () => {
    if (rec.path) records.push(rec)
    rec = { path: '', branch: '', prunable: false }
  }
  for (const field of out.split('\0')) {
    if (field === '') {
      flush()
      continue
    }
    if (field.startsWith('worktree ')) rec.path = field.slice(9)
    else if (field.startsWith('branch ')) rec.branch = field.slice(7)
    else if (field === 'prunable' || field.startsWith('prunable ')) rec.prunable = true
  }
  flush()
  return records
}

function requestedWorktreeBranch(args) {
  if (args.includes('--detach')) return null
  const flag = args.includes('-b') ? args.indexOf('-b') : args.indexOf('--create-branch')
  if (flag >= 0 && args[flag + 1]) {
    const name = args[flag + 1]
    return name.startsWith('refs/heads/') ? name : 'refs/heads/' + name
  }
  const sep = args.indexOf('--')
  const commitish = sep >= 0 ? args[sep + 2] : null
  if (!commitish || oidPattern.test(commitish)) return null
  return commitish.startsWith('refs/heads/') ? commitish : 'refs/heads/' + commitish
}

// A manually deleted checkout stays in `worktree list` as prunable and still
// holds its branch. add then fails with "missing but already registered" or
// "already used by worktree". If this path or branch has a prunable
// registration, prune inside the add lock so a concurrent add cannot reuse
// the path or branch in between. prune without -f never touches live worktrees.
async function pruneStaleWorktreeRegistration(repo, wt, args) {
  let records
  try {
    records = parseWorktreeList(await worktreePorcelain(repo))
  } catch {
    // list can hit the same commondir race as add; let add report it.
    return
  }
  const wanted = await pathKey(wt)
  const branch = requestedWorktreeBranch(args)
  let stale = false
  for (const rec of records) {
    if (!rec.prunable || !rec.path) continue
    if ((await pathKey(rec.path)) === wanted || (branch && rec.branch === branch)) {
      stale = true
      break
    }
  }
  if (stale) await git(repo, 'worktree', 'prune').catch(() => {})
}

/**
 * `git worktree add`, serialized per repository. A commondir race is retried
 * here only when the add does not create a branch: git 2.47's `add -b` creates
 * the branch first, so a retry with `-b` would fail with "already exists".
 * Callers that pass `-b` must retry themselves and re-check whether the branch
 * now exists. prepareWorktree already retries commondir errors on the outside,
 * so the worst case is worktreeAddAttempts nested in worktreeAddAttempts (4×4).
 */
async function worktreeAdd(repo, wt, ...args) {
  const retryable = !args.includes('-b') && !args.includes('--create-branch')
  const attempts = retryable ? worktreeAddAttempts : 1
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await withWorktreeAddLock(repo, async () => {
        if (worktreeAddHook) await worktreeAddHook({ repo, path: wt, args, attempt })
        await pruneStaleWorktreeRegistration(repo, wt, args)
        await git(repo, 'worktree', 'add', ...args)
      })
      return
    } catch (err) {
      last = err
      if (await isRegisteredWorktree(repo, wt)) return
      if (!retryable || !isCommondirRace(err) || attempt === attempts - 1) throw err
      if (!(await abandonIncompleteWorktree(repo, wt))) throw err
      await sleep(20 * 2 ** attempt)
    }
  }
  throw last
}

function oid(value) {
  verify(typeof value === 'string' && oidPattern.test(value), 'Expected a full lowercase Git commit SHA')
  return value
}

function checkoutPath(value) {
  verify(typeof value === 'string' && isAbsolute(value), 'A worktree path must be absolute')
  return resolve(value)
}

async function checkedRef(repo, ref, pattern) {
  verify(typeof ref === 'string' && pattern.test(ref), 'Invalid managed Git ref: ' + ref)
  await git(repo, 'check-ref-format', ref)
  return ref
}

async function ticketBranch(repo, name) {
  verify(typeof name === 'string', 'A ticket branch is required')
  const short = name.replace(/^refs\/heads\//, '')
  verify(ticketPattern.test(short), 'Invalid ticket branch: ' + name)
  await git(repo, 'check-ref-format', 'refs/heads/' + short)
  return short
}

/** Canonical locations of this checkout and its shared Git administration directory. */
export async function repoInfo(cwd) {
  const [root, common] = await Promise.all([
    git(cwd, 'rev-parse', '--show-toplevel'),
    git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
  ])
  return { root: await realpath(root), commonDir: await realpath(common) }
}

/** Read only HEAD, a local heads ref (short or full), or a literal full object ID. */
export async function resolveRef(repo, ref) {
  verify(typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-'), 'Invalid local Git ref')
  let rev = ref
  if (!oidPattern.test(ref) && ref !== 'HEAD') {
    verify(!ref.startsWith('refs/') || ref.startsWith('refs/heads/'), 'Expected a local branch ref')
    const short = ref.replace(/^refs\/heads\//, '')
    verify(short && !short.startsWith('-'), 'Invalid local branch')
    rev = 'refs/heads/' + short
    await git(repo, 'check-ref-format', rev)
  }
  const commit = oid(await git(repo, 'rev-parse', '--verify', '--end-of-options', rev + '^{commit}'))
  // A full SHA supplied by the caller must identify a commit itself, not a tag object.
  if (oidPattern.test(ref)) verify(commit === ref, 'SHA must identify the commit directly')
  return commit
}

/** Existence of an exact local branch, including on Git older than 2.43. */
export async function localRefExists(repo, ref) {
  verify(typeof ref === 'string' && ref.startsWith('refs/heads/'), 'Expected a full local branch ref')
  await git(repo, 'check-ref-format', ref)
  try {
    await git(repo, 'show-ref', '--exists', ref)
    return true
  } catch (err) {
    if (err.code === 2) return false
    // Git 2.43+ distinguishes absence (2) from lookup errors (1). Older
    // versions reject this fixed, validated invocation with usage exit 129.
    // Don't turn a modern lookup error into a negative existence result.
    if (err.code !== 129) throw err
  }
  try {
    await git(repo, 'show-ref', '--verify', '--quiet', ref)
    return true
  } catch (err) {
    // Legacy exact lookup silently exits 1 for a missing ref. Preserve
    // diagnostics (and any other exit code) rather than hiding Git failures.
    if (err.code === 1 && err.stderr === '' && err.stdout === '') return false
    throw err
  }
}

async function requireUnoccupied(repo, ref) {
  const entries = (await worktreePorcelain(repo)).split('\0')
  verify(!entries.includes('branch ' + ref), 'Integration target is checked out in a worktree: ' + ref)
}

/** Atomically claim a completely new integration/<run> branch at a local commit. */
export async function initIntegration(repo, ref, baseRef) {
  await checkedRef(repo, ref, targetPattern)
  const base = await resolveRef(repo, baseRef)
  await requireUnoccupied(repo, ref)
  await git(
    repo,
    'update-ref',
    '--create-reflog',
    '-m',
    'dsh-agent-teams: start',
    ref,
    base,
    '0'.repeat(base.length),
  )
  return base
}

/** True iff the first commit is an ancestor of (or equal to) the second. Errors are not a negative answer. */
export async function isAncestor(repo, ancestor, descendant) {
  return (await optionalGit(repo, 'merge-base', '--is-ancestor', oid(ancestor), oid(descendant))) !== null
}

async function checkoutInfo(repo, path) {
  const wt = checkoutPath(path)
  const stat = await exists(wt)
  verify(stat?.isDirectory() && !stat.isSymbolicLink(), 'Expected a real worktree directory: ' + wt)
  const [wantedRoot, info, owner] = await Promise.all([realpath(wt), repoInfo(wt), repoInfo(rootOf(repo))])
  verify(
    info.root === wantedRoot && info.commonDir === owner.commonDir,
    'Wrong worktree root or Git repository: ' + wt,
  )
  // Recheck the issued common directory too, if the caller retained repoInfo from dispatch.
  if (typeof repo === 'object' && repo.commonDir)
    verify(info.commonDir === repo.commonDir, 'Git repository identity changed')
  return wt
}

async function workState(wt, { trackedOnly = false } = {}) {
  const [head, branch, changes, admin] = await Promise.all([
    git(wt, 'rev-parse', '--verify', 'HEAD^{commit}'),
    optionalGit(wt, 'symbolic-ref', '--quiet', 'HEAD'),
    trackedOnly
      ? git(wt, 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=untracked', '-z')
      : git(wt, 'status', '--porcelain=v1', '--untracked-files=all', '-z'),
    git(wt, 'rev-parse', '--absolute-git-dir'),
  ])
  const markers = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_START',
  ]
  const operations = await Promise.all(markers.map((marker) => exists(join(admin, marker))))
  return { head: oid(head), branch, clean: !changes, inProgress: operations.some(Boolean) }
}

/** A fresh invocation starts clean at exactly base. An authorized same-ticket resume may retain local edits. */
export async function inspectWorktree(repo, path, branch, baseSha, { resume = false } = {}) {
  const name = await ticketBranch(repo, branch)
  const wt = await checkoutInfo(repo, path)
  const state = await workState(wt)
  verify(state.branch === 'refs/heads/' + name, 'Unexpected ticket branch at ' + wt)
  verify(!state.inProgress, 'Unfinished Git operation in ticket worktree: ' + wt)
  if (resume) {
    verify(await isAncestor(repo, baseSha, state.head), 'Ticket HEAD does not descend from its assigned base')
  } else {
    verify(state.head === oid(baseSha), 'Ticket HEAD differs from its frozen base')
    verify(state.clean, 'Fresh ticket worktree is dirty: ' + wt)
  }
  return { head: state.head, clean: state.clean }
}

/**
 * Create or reattach only the assigned ticket branch; never reset it or remove
 * an existing checkout. A commondir race is retried here, re-checking whether
 * the branch already exists: git 2.47's `worktree add -b` may create the branch
 * and then fail before the worktree exists. A leftover branch is kept so a
 * later call can attach it; it is never deleted.
 */
export async function prepareWorktree(repo, path, branch, baseSha, { resume = false } = {}) {
  const wt = checkoutPath(path)
  const name = await ticketBranch(repo, branch)
  const base = await resolveRef(repo, oid(baseSha))
  if (!(await exists(wt))) {
    await mkdir(dirname(wt), { recursive: true })
    await attachTicketWorktree(repo, wt, name, base, resume)
  }
  return inspectWorktree(repo, wt, name, base, { resume })
}

// Retries a commondir race, re-checking the branch each time. When the retry
// uses worktree add without -b, worktreeAdd may retry too; the worst case is
// worktreeAddAttempts × worktreeAddAttempts (4×4) attempts.
async function attachTicketWorktree(repo, wt, name, base, resume) {
  const ref = 'refs/heads/' + name
  let last
  for (let attempt = 0; attempt < worktreeAddAttempts; attempt++) {
    try {
      if (await localRefExists(repo, ref)) {
        const existing = await resolveRef(repo, ref)
        verify(
          resume ? await isAncestor(repo, base, existing) : existing === base,
          'Existing ticket branch has an unexpected base or HEAD',
        )
        await worktreeAdd(repo, wt, '--', wt, name)
      } else {
        verify(!resume, 'Cannot resume a missing ticket branch')
        await worktreeAdd(repo, wt, '-b', name, '--', wt, base)
      }
      return
    } catch (err) {
      last = err
      if (await isRegisteredWorktree(repo, wt)) return
      if (!isCommondirRace(err) || attempt === worktreeAddAttempts - 1) throw err
      if (!(await abandonIncompleteWorktree(repo, wt))) throw err
      await sleep(20 * 2 ** attempt)
    }
  }
  throw last
}

/** Verify a completed worker's clean checkout and freeze its non-empty commit history. */
export async function verifySource(repo, path, branch, baseSha) {
  const state = await inspectWorktree(repo, path, branch, baseSha, { resume: true })
  verify(state.clean && state.head !== baseSha, 'Ticket must have a clean worktree and a new commit')
  return state.head
}

/** Verify a no_changes worker left its worktree clean at the exact frozen base without new commits. */
export async function verifyNoChanges(repo, path, branch, baseSha) {
  const state = await inspectWorktree(repo, path, branch, baseSha, { resume: true })
  verify(state.clean, 'Ticket declared no_changes but left uncommitted changes in the worktree')
  verify(state.head === oid(baseSha), 'Ticket declared no_changes but created new commits on the ticket branch')
  return state.head
}

/**
 * Fast-forward a retained ticket worktree from oldBaseSha to tipSha only when
 * it exists on its assigned branch with no unfinished Git operation, is clean
 * (including untracked files) at oldBaseSha, and oldBaseSha is an ancestor of
 * tipSha. Dirty or already-committed worktrees stay untouched and return false.
 */
export async function fastForwardCleanWorktree(repo, path, branch, oldBaseSha, tipSha) {
  const oldBase = oid(oldBaseSha)
  const nextTip = oid(tipSha)
  const wt = checkoutPath(path)
  if (!(await exists(wt))) return false
  const name = await ticketBranch(repo, branch)
  const checked = await checkoutInfo(repo, wt)
  const state = await workState(checked)
  if (state.branch !== 'refs/heads/' + name || state.inProgress || !state.clean || state.head !== oldBase) {
    return false
  }
  if (oldBase === nextTip) return true
  if (!(await isAncestor(repo, oldBase, nextTip))) return false
  try {
    await git(checked, 'merge', '--ff-only', '--no-overwrite-ignore', nextTip)
  } catch {
    return false
  }
  return (await resolveRef(checked, 'HEAD')) === nextTip
}

/** Repository paths that differ between two commits. -z keeps unusual names unquoted; renames count as delete plus add. */
export async function changedFiles(repo, fromSha, toSha) {
  const out = await git(repo, 'diff', '--name-only', '--no-renames', '-z', oid(fromSha), oid(toSha), '--')
  return out.split('\0').filter(Boolean)
}

/**
 * Paths a ticket commit changes itself, measured from its merge base with the
 * integration tip: a worker that merged the tip to resolve a conflict does not
 * count the other tickets' files it brought in.
 */
export async function ownChangedFiles(repo, tipSha, sourceSha) {
  const base = (await git(repo, 'merge-base', oid(tipSha), oid(sourceSha))).trim()
  return changedFiles(repo, base, sourceSha)
}

const pinPrefix = 'refs/dsh-agent-teams/candidates/'
function candidatePin(candidate) {
  return pinPrefix + oid(candidate)
}

/** Full message of the precise immutable commit, including its completion metadata. */
export async function readCommitMessage(repo, sha) {
  const commit = await resolveRef(repo, oid(sha))
  return git(repo, 'show', '-s', '--format=%B', commit)
}

async function candidateOwner(wt, create, kind = 'candidate') {
  // This file is private to the linked checkout, outside the tracked/tested tree.
  // A candidate and a probe carry different markers, so neither helper adopts the other's checkout.
  const admin = await git(wt, 'rev-parse', '--absolute-git-dir')
  const marker = join(admin, 'dsh-agent-teams-' + kind + '-v1')
  const expected = await realpath(wt)
  if (create) await writeFile(marker, expected, { encoding: 'utf8', flag: 'wx' })
  else
    verify(
      (await exists(marker)) && (await readFile(marker, 'utf8')) === expected,
      'Checkout is not a ' + kind + ' owned by dsh-agent-teams: ' + wt,
    )
}

async function parentsOf(repo, candidate) {
  return (await git(repo, 'show', '-s', '--format=%P', oid(candidate))).split(' ').filter(Boolean)
}

/** Verify the exact ordered merge parents recorded in a durable publication intent. */
export async function assertMergeParents(repo, candidateSha, oldTip, sourceSha) {
  const parents = await parentsOf(repo, candidateSha)
  verify(
    parents.length === 2 && parents[0] === oid(oldTip) && parents[1] === oid(sourceSha),
    'Candidate is not the expected two-parent merge',
  )
}

// A modified test copy is not a failing test on the submitted revision. Stop
// immediately, without attributing the result to a ticket or opening a repair.
export class CheckIntegrityError extends Error {}

export async function assertCheckedTree(repo, path, expectedSha, kind = 'probe') {
  try {
    verify(kind === 'probe' || kind === 'candidate', 'Expected a probe or candidate')
    const wt = await checkoutInfo(repo, path)
    await candidateOwner(wt, false, kind)
    // Untracked test output is a cleanup concern. Staged output, even a new
    // file, changes the index and must invalidate this result.
    const state = await workState(wt, { trackedOnly: true })
    verify(
      state.branch === null && state.head === oid(expectedSha) && state.clean && !state.inProgress,
      'HEAD, index or tracked files changed, or an operation is pending',
    )
    return state.head
  } catch (cause) {
    throw new CheckIntegrityError('Cannot verify ' + kind + ' at ' + expectedSha + ': ' + cause.message, { cause })
  }
}

/** Re-check the isolated checkout after tests and before recording a green candidate. */
export async function assertCandidate(repo, path, expectedSha) {
  const wt = await checkoutInfo(repo, path)
  await candidateOwner(wt, false)
  const state = await workState(wt)
  verify(
    state.branch === null && state.head === oid(expectedSha) && state.clean && !state.inProgress,
    'Candidate checkout changed, is on a branch, or has pending work',
  )
  return state.head
}

/**
 * Build (or re-adopt) an exact detached trial merge. Its Git ref keeps an
 * unpublished SHA reachable across crash recovery and Git garbage collection.
 * On conflict stop: inspect the named checkout, resolve and commit the merge,
 * or explicitly abort it. Retrying recognizes the resolved parent pair.
 */
export async function buildCandidate(repo, path, oldTip, sourceSha) {
  const wt = checkoutPath(path)
  const old = await resolveRef(repo, oid(oldTip))
  const source = await resolveRef(repo, oid(sourceSha))
  verify(
    !(await isAncestor(repo, source, old)),
    'Source already belongs to this baseline; reconcile its existing intent',
  )
  if (!(await exists(wt))) {
    await mkdir(dirname(wt), { recursive: true })
    await worktreeAdd(repo, wt, '--detach', '--', wt, old)
    await candidateOwner(wt, true)
  }
  await checkoutInfo(repo, wt)
  await candidateOwner(wt, false)
  const state = await workState(wt)
  verify(state.branch === null, 'Candidate directory must be a detached worktree')
  verify(
    state.clean && !state.inProgress,
    'Candidate checkout has local changes or an unfinished operation: ' +
      wt +
      '. Inspect git status; resolve and commit the trial merge, or explicitly abort it before retrying.',
  )
  const parents = await parentsOf(repo, state.head)
  let candidate = state.head
  if (parents.length !== 2 || parents[0] !== old || parents[1] !== source) {
    if (state.head !== old) {
      // Keep every commit reachable before switching away. Unknown detached work is never discarded.
      const pinned = await optionalGit(repo, 'show-ref', '--verify', '--quiet', candidatePin(state.head))
      verify(
        pinned !== null || (await isAncestor(repo, state.head, old)),
        'Unrecognized detached HEAD in candidate directory; preserve it before proceeding: ' + wt,
      )
      await git(wt, 'switch', '--detach', '--no-overwrite-ignore', old)
    }
    try {
      await git(
        wt,
        'merge',
        '--no-ff',
        '--no-edit',
        '--no-overwrite-ignore',
        '-m',
        'dsh-agent-teams: verify ' + source,
        source,
      )
    } catch (err) {
      // A content conflict is the ticket's to resolve on its own branch: record the
      // files, abort the plugin-owned trial so the checkout is clean for the next try.
      const conflicts = await optionalGit(wt, 'diff', '--name-only', '--diff-filter=U').catch(() => null)
      if (conflicts) {
        await git(wt, 'merge', '--abort')
        const files = conflicts.split(/\r?\n/).filter(Boolean)
        const error = new Error('Trial merge conflicts with the integration tip in: ' + files.join(', '), {
          cause: err,
        })
        error.conflicts = files
        throw error
      }
      throw new Error(
        'Trial merge failed; checkout preserved at ' +
          wt +
          '. Inspect git status; resolve and commit the merge or explicitly abort it. ' +
          err.message,
        { cause: err },
      )
    }
    candidate = await resolveRef(wt, 'HEAD')
  }
  await assertCandidate(repo, wt, candidate)
  await assertMergeParents(repo, candidate, old, source)
  await git(repo, 'update-ref', candidatePin(candidate), candidate)
  return candidate
}

/**
 * A merge train: in a fresh plugin-owned detached checkout of oldTip, merge
 * each source in order with --no-ff, so merge i has the parents (merge i-1 or
 * oldTip, source i) and can be published by itself with publishCandidate. A
 * source that conflicts is aborted and skipped; the next one merges onto the
 * previous merge. Each merge is pinned like a candidate until it is published
 * or unpinned. A non-conflict failure stops the train with err.headSha,
 * err.merges (and err.sourceSha when attributable to a source) plus
 * err.unpinFailures set, leaving the checkout preserved for inspection. Pins
 * stay intact by default until the caller confirms the checkout is released;
 * pass { unpinOnFailure: true } to drop them immediately before returning.
 * @returns { merges: [{ sourceSha, sha }], conflicts: [{ sourceSha, files }] }
 */
export async function buildTrain(repo, path, oldTip, sources, { unpinOnFailure = false } = {}) {
  const wt = checkoutPath(path)
  const old = await resolveRef(repo, oid(oldTip))
  verify(Array.isArray(sources) && sources.length > 0, 'A merge train needs at least one source')
  verify(!(await exists(wt)), 'Merge train checkout already exists: ' + wt)
  await mkdir(dirname(wt), { recursive: true })
  try {
    await worktreeAdd(repo, wt, '--detach', '--', wt, old)
    await candidateOwner(wt, true)
  } catch (err) {
    err.trainSetup = true
    throw err
  }
  const merges = [],
    conflicts = []
  let head = old
  for (const value of sources) {
    const source = await resolveRef(repo, oid(value))
    if (await isAncestor(repo, source, head)) {
      const error = new Error('Source ' + source + ' already belongs to the merge train base; inspect the ticket branch')
      error.sourceSha = source
      error.headSha = head
      error.merges = [...merges]
      // Keep pins until the caller confirms the preserved checkout is released
      // unless eager unpinning is explicitly requested.
      error.unpinFailures = unpinOnFailure ? await unpinAll(repo, merges) : []
      throw error
    }
    try {
      await git(wt, 'merge', '--no-ff', '--no-edit', '--no-overwrite-ignore', '-m', 'dsh-agent-teams: verify ' + source, source)
    } catch (err) {
      const files = await optionalGit(wt, 'diff', '--name-only', '--diff-filter=U').catch(() => null)
      if (files) {
        // Back to the previous merge, clean, so the rest of the train still merges.
        await git(wt, 'merge', '--abort')
        conflicts.push({ sourceSha: source, files: files.split(/\r?\n/).filter(Boolean) })
        continue
      }
      const error = new Error(
        'Merge train failed to merge ' + source + '; checkout preserved at ' + wt + '. ' + err.message,
        { cause: err },
      )
      error.sourceSha = source
      error.headSha = head
      error.merges = [...merges]
      // Keep pins until the caller confirms the preserved checkout is released
      // unless eager unpinning is explicitly requested. A pin that cannot be
      // dropped is reported on the error, never swallowed.
      error.unpinFailures = unpinOnFailure ? await unpinAll(repo, merges) : []
      throw error
    }
    const sha = await resolveRef(wt, 'HEAD')
    await assertMergeParents(repo, sha, head, source)
    await git(repo, 'update-ref', candidatePin(sha), sha)
    merges.push({ sourceSha: source, sha })
    head = sha
  }
  try {
    await assertCandidate(repo, wt, head)
  } catch (err) {
    err.headSha = head
    err.merges = [...merges]
    err.unpinFailures = unpinOnFailure ? await unpinAll(repo, merges) : []
    throw err
  }
  return { merges, conflicts }
}

/**
 * Move a clean plugin-owned candidate checkout from one commit to another
 * (a merge train bisects in its own checkout instead of adding probes).
 */
export async function switchCandidate(repo, path, fromSha, toSha) {
  const wt = checkoutPath(path)
  await assertCheckedTree(repo, wt, fromSha, 'candidate')
  const to = await resolveRef(repo, oid(toSha))
  if (to !== fromSha) await git(wt, 'switch', '--detach', '--no-overwrite-ignore', to)
  return assertCheckedTree(repo, wt, to, 'candidate')
}

/**
 * Drop the reachability pin of a candidate or train merge that will not be
 * published. Idempotent: a pin that is already gone (publication deletes it) is
 * not an error. @returns whether a pin was deleted.
 */
export async function unpinCandidate(repo, sha) {
  const ref = candidatePin(sha)
  if ((await optionalGit(repo, 'show-ref', '--verify', '--quiet', ref)) === null) return false
  await git(repo, 'update-ref', '-d', ref, oid(sha))
  return true
}

/** Unpin every merge, collecting failures as [{ sha, message }] so the caller can report them. */
async function unpinAll(repo, merges) {
  const failed = []
  for (const x of merges) {
    try {
      await unpinCandidate(repo, x.sha)
    } catch (err) {
      failed.push({ sha: x.sha, message: String(err?.message ?? err).slice(-500) })
    }
  }
  return failed
}

/**
 * Remove only a clean plugin-owned trial at the requested SHA. Never force
 * deletion. Ignored regenerable output (node_modules, build/) goes with the
 * checkout; untracked files, credentials and other ignored files keep it, and
 * the error names them (the same rule as cleanupWorktree).
 */
export async function releaseCandidate(repo, path, expectedSha) {
  const wt = checkoutPath(path)
  await assertCandidate(repo, wt, expectedSha)
  const reason = await localFilesReason(wt)
  verify(!reason, 'Candidate retained: ' + reason)
  await git(repo, 'worktree', 'remove', '--', wt)
}

async function assertProbe(repo, wt, sha) {
  await checkoutInfo(repo, wt)
  await candidateOwner(wt, false, 'probe')
  const state = await workState(wt)
  verify(
    state.branch === null && state.head === sha && state.clean && !state.inProgress,
    'Probe checkout changed, is on a branch, or has local changes: ' + wt,
  )
}

/**
 * A detached plugin-owned checkout of an already published commit, where the
 * final full check and its bisection run. Re-adopts a clean probe of the same
 * commit left by an interrupted process; refuses anything else at the path.
 */
export async function addProbe(repo, path, sha) {
  const wt = checkoutPath(path)
  const commit = await resolveRef(repo, oid(sha))
  if (!(await exists(wt))) {
    await mkdir(dirname(wt), { recursive: true })
    await worktreeAdd(repo, wt, '--detach', '--', wt, commit)
    await candidateOwner(wt, true, 'probe')
  }
  await assertProbe(repo, wt, commit)
  return wt
}

/** Remove only a clean probe this plugin created, at the expected commit. Never forces; keeps local files like releaseCandidate. */
export async function releaseProbe(repo, path, sha) {
  const wt = checkoutPath(path)
  await assertCheckedTree(repo, wt, sha)
  const reason = await localFilesReason(wt)
  verify(!reason, 'Probe retained: ' + reason)
  await git(repo, 'worktree', 'remove', '--', wt)
}

/** The first-parent commits after base up to tip, oldest first: on an integration ref, one merge per landed ticket. */
export async function firstParentCommits(repo, baseSha, tipSha) {
  const out = await git(repo, 'rev-list', '--first-parent', '--reverse', oid(baseSha) + '..' + oid(tipSha), '--')
  return out.split(/\r?\n/).filter(Boolean).map(oid)
}

/** Compare-and-swap the unoccupied integration ref. All external writers must obey the same ownership convention. */
export async function publishCandidate(repo, ref, oldTip, candidateSha, beforePublish) {
  await checkedRef(repo, ref, targetPattern)
  const old = oid(oldTip)
  const candidate = oid(candidateSha)
  const parents = await parentsOf(repo, candidate)
  verify(parents.length === 2 && parents[0] === old, 'Cannot publish a candidate built on a different tip')
  await requireUnoccupied(repo, ref)
  await runGit(repo, ['update-ref', '-m', 'dsh-agent-teams: publish', ref, candidate, old], beforePublish)
  // From this instant the target keeps the candidate reachable. Ref housekeeping
  // must not turn a successful CAS into a failed publication for the caller.
  try {
    await git(repo, 'update-ref', '-d', candidatePin(candidate), candidate)
  } catch {
    /* Retained pin: its commit is on the target now, and sweepCandidatePins drops it later. */
  }
  return candidate
}

// Comparable form of a checkout path: canonical when it exists, case-folded on Windows.
// A missing path takes the canonical form of its nearest existing ancestor.
async function pathKey(path) {
  let full = resolve(path)
  const rest = []
  for (;;) {
    try {
      full = join(await realpath(full), ...rest)
      break
    } catch (err) {
      if (err.code !== 'ENOENT' || dirname(full) === full) throw err
      rest.unshift(basename(full))
      full = dirname(full)
    }
  }
  return process.platform === 'win32' ? full.toLowerCase() : full
}

function inside(root, path) {
  const rest = relative(root, path)
  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest)
}

async function worktreeList(repo) {
  const entries = []
  for (const record of (await worktreePorcelain(repo)).split('\0\0')) {
    const fields = record.split('\0').filter(Boolean)
    const path = fields.find((f) => f.startsWith('worktree '))?.slice('worktree '.length)
    if (!path) continue
    const branch = fields.find((f) => f.startsWith('branch '))?.slice('branch '.length) ?? null
    entries.push({ key: await pathKey(path), branch })
  }
  return entries
}

/** The local branch a base ref names: a branch itself, HEAD's branch, or none for a commit ID. */
async function baseBranch(repo, baseRef) {
  if (typeof baseRef !== 'string' || !baseRef || oidPattern.test(baseRef)) return null
  if (baseRef === 'HEAD') return optionalGit(repo, 'symbolic-ref', '--quiet', 'HEAD')
  return 'refs/heads/' + baseRef.replace(/^refs\/heads\//, '')
}

export { baseBranch as resolveBaseBranchRef }

const remoteNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** Read the configured URL for a Git remote (or null if unset). */
export async function remoteUrl(repo, remote = 'origin') {
  verify(typeof remote === 'string' && remoteNamePattern.test(remote), 'Invalid Git remote name: ' + remote)
  return optionalGit(repo, 'remote', 'get-url', remote)
}

/** Read a remote's default branch name from refs/remotes/<remote>/HEAD, or null if unknown. */
export async function remoteDefaultBranch(repo, remote = 'origin') {
  verify(typeof remote === 'string' && remoteNamePattern.test(remote), 'Invalid Git remote name: ' + remote)
  const short = await optionalGit(repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/' + remote + '/HEAD')
  if (!short) return null
  return short.startsWith(remote + '/') ? short.slice(remote.length + 1) : short
}

/**
 * Push a verified integration branch ref to a remote, with optional Git push options
 * (e.g. GitLab merge_request.* options). Returns both stdout and stderr so remote
 * banners (such as GitLab MR links) can be parsed.
 */
export async function pushBranch(repo, { remote = 'origin', ref, expectedSha, pushOptions = [] }) {
  verify(typeof remote === 'string' && remoteNamePattern.test(remote), 'Invalid Git remote name: ' + remote)
  await checkedRef(repo, ref, targetPattern)
  verify(Array.isArray(pushOptions), 'pushOptions must be an array')
  const args = ['push']
  for (const opt of pushOptions) {
    verify(
      typeof opt === 'string' && opt.length > 0 && !/[\r\n\0]/.test(opt),
      'Invalid Git push option',
    )
    args.push('--push-option=' + opt)
  }
  args.push('--', remote, oid(expectedSha) + ':' + ref)
  return runGitOutput(repo, args)
}

/**
 * Safely fast-forward baseRef to expectedSha (the verified tip of targetRef).
 * Never force-merges or overwrites dirty tracked changes. When baseRef is checked
 * out in a worktree, runs `git merge --ff-only` inside that worktree only if tracked
 * files are clean and no Git operation is in progress; when baseRef is not checked
 * out anywhere, atomically fast-forwards the ref with CAS `update-ref`.
 * When deleteTarget is true, atomically removes targetRef after verifying ancestry.
 */
export async function fastForwardToBase(repo, { targetRef, baseRef, expectedSha, deleteTarget = true }) {
  await checkedRef(repo, targetRef, targetPattern)
  const tip = oid(expectedSha)
  if (!(await localRefExists(repo, targetRef))) {
    return { ok: false, fallbackEligible: false, reason: '集成分支不存在：' + targetRef.replace(/^refs\/heads\//, '') }
  }
  const actual = await resolveRef(repo, targetRef)
  if (actual !== tip) {
    return {
      ok: false,
      fallbackEligible: false,
      reason: '集成分支指向已变化（期望 ' + tip.slice(0, 12) + '，实际 ' + actual.slice(0, 12) + '）',
    }
  }
  const baseBranchRef = await baseBranch(repo, baseRef)
  if (!baseBranchRef) {
    return { ok: false, fallbackEligible: true, reason: '基线 ' + baseRef + ' 不是本地分支，无法快进合并' }
  }
  const targetBranch = baseBranchRef.replace(/^refs\/heads\//, '')
  if (!(await localRefExists(repo, baseBranchRef))) {
    return { ok: false, fallbackEligible: true, reason: '目标本地分支 ' + targetBranch + ' 不存在' }
  }
  const baseTip = await resolveRef(repo, baseBranchRef)
  const alreadyMerged = baseTip === tip || (await isAncestor(repo, tip, baseTip))
  const worktrees = parseWorktreeList(await worktreePorcelain(repo))
  if (!alreadyMerged) {
    if (!(await isAncestor(repo, baseTip, tip))) {
      return {
        ok: false,
        fallbackEligible: true,
        reason: '目标分支 ' + targetBranch + ' 已有新提交，无法快进合并（non-ff）',
      }
    }
    const checkedOut = worktrees.find((w) => w.branch === baseBranchRef)
    if (checkedOut) {
      const state = await workState(checkedOut.path, { trackedOnly: true })
      if (state.inProgress) {
        return { ok: false, fallbackEligible: true, reason: '工作区存在未完成的 Git 操作，无法快进合并' }
      }
      if (!state.clean) {
        return { ok: false, fallbackEligible: true, reason: '工作区存在未提交改动，无法快进合并' }
      }
      if (state.head !== baseTip) {
        return { ok: false, fallbackEligible: true, reason: '工作区 HEAD 与目标分支不一致，无法快进合并' }
      }
      try {
        await git(checkedOut.path, 'merge', '--ff-only', tip)
      } catch (err) {
        const detail = String(err?.stderr || err?.stdout || err?.message || '').trim().replace(/\s+/g, ' ').slice(0, 240)
        return { ok: false, fallbackEligible: true, reason: '快进合并失败：' + (detail || '工作区存在冲突文件') }
      }
    } else {
      try {
        await git(
          repo,
          'update-ref',
          '--create-reflog',
          '-m',
          'dsh-agent-teams: fast-forward merge ' + targetRef,
          baseBranchRef,
          tip,
          baseTip,
        )
      } catch (err) {
        const detail = String(err?.stderr || err?.message || '').trim().replace(/\s+/g, ' ').slice(0, 240)
        return { ok: false, fallbackEligible: true, reason: '目标分支 ' + targetBranch + ' 更新失败：' + detail }
      }
    }
  }
  const afterTip = await resolveRef(repo, baseBranchRef)
  verify(await isAncestor(repo, tip, afterTip), 'Fast-forward merge verification failed for ' + targetBranch)

  let branchDeleted = false
  let branchDeleteSkippedReason = null
  if (deleteTarget) {
    const freshWorktrees = parseWorktreeList(await worktreePorcelain(repo))
    if (freshWorktrees.some((w) => w.branch === targetRef)) {
      branchDeleteSkippedReason = '集成分支正在其他工作树中检出，已保留'
    } else {
      try {
        await git(repo, 'update-ref', '-d', targetRef, tip)
        branchDeleted = true
      } catch (err) {
        branchDeleteSkippedReason = '清理集成分支失败：' + String(err?.stderr || err?.message || '').trim().slice(0, 200)
      }
    }
  }
  return {
    ok: true,
    targetBranch,
    targetRef,
    tipSha: tip,
    alreadyMerged,
    branchDeleted,
    ...(branchDeleteSkippedReason ? { branchDeleteSkippedReason } : {}),
  }
}

// Ignored output that installs, builds and test runs recreate. Workers build in
// their worktrees, so treating these as local data would keep every worktree.
// Matched by whole path segment; anything else ignored (.env, data dirs) still blocks.
//
// Two tiers, because names differ in how much a match proves:
// - cache dirs have one meaning, so they count at any depth (packages/x/node_modules);
// - generic dirs (build, dist, target, coverage) are also ordinary names for user
//   data (config/build/, data/target/), so they count only at the repository root
//   or directly under a package root, a directory holding a build manifest.
const cacheDirs = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.eggs',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.nyc_output',
])
const outputDirs = new Set(['target', 'dist', 'build', 'coverage'])
// Tauri v2 writes gen/permissions/autogenerated; the bare name is too generic to trust alone.
const generatedPath = ['gen', 'permissions', 'autogenerated']
const regenerableFile = /(\.py[co]|\.tsbuildinfo|^\.DS_Store)$/
// Files that mark a directory as a package root, so its build output sits beside them.
const manifestFiles = new Set([
  'package.json',
  'Cargo.toml',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'pubspec.yaml',
  'deno.json',
  'tsconfig.json',
])
const manifestSuffix = /\.(csproj|fsproj|vbproj|sln)$/
// Credentials and local data never count as regenerable, whatever directory holds them.
const sensitiveFile =
  /^(\.env($|\.)|\.envrc$|\.npmrc$|\.netrc$|\.pypirc$|id_(rsa|dsa|ecdsa|ed25519)|credentials?($|[._-])|secrets?($|[._-]))|\.(db|sqlite3?|key|pem|p12|pfx|jks|keystore|kdbx)$/i

function entrySegments(entry) {
  const segments = entry.replace(/\/+$/, '').split('/')
  return { segments, dirs: entry.endsWith('/') ? segments : segments.slice(0, -1) }
}

/** Directories (repo-relative, '' is the root) whose package-root status decides this entry. */
function packageRootCandidates(entry) {
  const { dirs } = entrySegments(entry)
  const found = []
  for (let i = 1; i < dirs.length; i++)
    if (outputDirs.has(dirs[i])) found.push(dirs.slice(0, i).join('/'))
  return found
}

/**
 * Whether an ignored status entry is only regenerable build or cache output.
 * isPackageRoot(dir) says whether a repo-relative directory holds a build
 * manifest; without it only the repository root hosts generic output dirs.
 */
export function isRegenerable(entry, isPackageRoot = () => false) {
  const { segments, dirs } = entrySegments(entry)
  if (!entry.endsWith('/') && sensitiveFile.test(segments.at(-1))) return false
  if (dirs.some((s) => cacheDirs.has(s) || s.endsWith('.egg-info'))) return true
  for (let i = 0; i < dirs.length; i++)
    if (outputDirs.has(dirs[i]) && (i === 0 || isPackageRoot(dirs.slice(0, i).join('/')))) return true
  for (let i = 0; i + generatedPath.length <= dirs.length; i++)
    if (generatedPath.every((s, j) => dirs[i + j] === s)) return true
  return !entry.endsWith('/') && regenerableFile.test(segments.at(-1))
}

/** The repo-relative directories among these that contain a build manifest. */
async function packageRoots(wt, dirs) {
  const roots = new Set()
  for (const dir of dirs) {
    try {
      const names = await readdir(join(wt, dir))
      if (names.some((n) => manifestFiles.has(n) || manifestSuffix.test(n))) roots.add(dir)
    } catch {
      // An unreadable directory is not a package root, so its output blocks cleanup.
    }
  }
  return roots
}

/**
 * Ignored output dirs that may hide credentials (build/.env) because git status
 * --ignored=matching reports only the directory. Cache dirs are not expanded:
 * a real node_modules can have 10^5 files (listing them overflows the plugin's
 * 8 MiB git buffer) and routinely contains package fixtures named .env or .pem,
 * which would block cleanup of almost every JavaScript worktree.
 */
function shouldInspectIgnoredDir(entry, isPackageRoot) {
  if (!entry.endsWith('/')) return false
  const { dirs } = entrySegments(entry)
  if (dirs.some((s) => cacheDirs.has(s) || s.endsWith('.egg-info'))) return false
  return dirs.some((s, i) => outputDirs.has(s) && (i === 0 || isPackageRoot(dirs.slice(0, i).join('/'))))
}

function repoRelative(dir) {
  if (typeof dir !== 'string') return null
  const rel = dir.replace(/\/+$/, '')
  if (!rel || isAbsolute(rel) || rel.startsWith('-') || rel.split('/').some((s) => s === '' || s === '.' || s === '..'))
    return null
  return rel
}

/** Sensitive-named entries under dir, without following symlinks or entering cache dirs. */
async function sensitiveNamesUnder(wt, dirEntry) {
  const rel = repoRelative(dirEntry)
  if (!rel) return []
  const start = join(wt, ...rel.split('/'))
  const st = await exists(start)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return []
  const found = []
  async function walk(abs, prefix) {
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name === '.' || ent.name === '..' || /[\0/\\]/.test(ent.name)) continue
      if (cacheDirs.has(ent.name) || ent.name.endsWith('.egg-info')) continue
      const next = prefix + '/' + ent.name
      if (ent.isSymbolicLink() || ent.isFile()) {
        if (sensitiveFile.test(ent.name)) found.push(next)
        continue
      }
      if (ent.isDirectory()) await walk(join(abs, ent.name), next)
    }
  }
  await walk(start, rel)
  return found
}

/**
 * Ignored credential files inside a regenerable output directory. ls-files
 * confirms they are ignored (nested .gitignore and negations) without
 * listing the whole tree; the walk never follows symlinks or leaves wt.
 */
async function ignoredSensitiveInDir(wt, dirEntry) {
  const candidates = await sensitiveNamesUnder(wt, dirEntry)
  if (!candidates.length) return []
  const confirmed = []
  try {
    for (let i = 0; i < candidates.length; i += 100) {
      const listed = await git(
        wt,
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
        '--',
        ...candidates.slice(i, i + 100),
      )
      confirmed.push(...listed.split('\0').filter(Boolean))
    }
    return confirmed
  } catch {
    // If Git cannot say, keep the worktree rather than delete credentials.
    return candidates
  }
}

/**
 * Why a worktree must stay, or null when nothing local would be lost. A plain
 * git worktree remove deletes ignored files without complaint, and user config
 * can hide untracked files or submodule changes, so every option is explicit.
 * Ignored build and cache output (isRegenerable) is not local data and does
 * not block; git worktree remove deletes it with the worktree. A regenerable
 * output directory (build/, dist/, target/, coverage/) is still inspected for
 * ignored credential files, which do block.
 */
async function localFilesReason(wt) {
  const status = await git(
    wt,
    'status',
    '--porcelain=v1',
    '--ignored=matching',
    '--untracked-files=all',
    '--ignore-submodules=none',
    '--no-renames',
    '-z',
  )
  if (!status) return null
  const kinds = { 'tracked changes': [], untracked: [], ignored: [] }
  const entries = status.split('\0').filter(Boolean)
  const ignoredNames = entries.filter((e) => e.startsWith('!!')).map((e) => e.slice(3))
  const roots = await packageRoots(wt, [...new Set(ignoredNames.flatMap(packageRootCandidates))])
  const isPackageRoot = (dir) => roots.has(dir)
  for (const entry of entries) {
    const code = entry.slice(0, 2)
    const name = entry.slice(3)
    if (code === '!!' && isRegenerable(name, isPackageRoot)) {
      if (shouldInspectIgnoredDir(name, isPackageRoot))
        kinds.ignored.push(...(await ignoredSensitiveInDir(wt, name)))
      continue
    }
    kinds[code === '!!' ? 'ignored' : code === '??' ? 'untracked' : 'tracked changes'].push(name)
  }
  // Names only, bounded, and quoted so a hostile file name stays one inert token in the diagnostic.
  const found = Object.entries(kinds).filter(([, names]) => names.length)
  if (!found.length) return null
  const parts = found
    .map(([kind, names]) => {
      const shown = names.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 120)))
      const more = names.length > shown.length ? ', and ' + (names.length - shown.length) + ' more' : ''
      return kind + ': ' + shown.join(', ') + more
    })
  return 'worktree has uncommitted local files (' + parts.join('; ') + '): ' + wt
}

/**
 * Remove one integrated ticket's recorded worktree and branch. Refuses (throws)
 * a protected branch, a path outside the plugin worktree root, the main
 * worktree, or a branch checked out elsewhere. Skips (with a reason) work not
 * merged into the integration branch or a worktree holding tracked changes,
 * untracked or ignored files. Never forces: git worktree remove, then git
 * branch -d against the integration branch as its upstream, then git worktree
 * prune. Repeating it is harmless.
 */
export async function cleanupWorktree(repo, { path, branch, target, baseRef, root, mergedInto = null }) {
  await checkedRef(repo, target, targetPattern)
  const ref = 'refs/heads/' + String(branch ?? '').replace(/^refs\/heads\//, '')
  const baseBranchRef = await baseBranch(repo, baseRef)
  const protectedRefs = [target, baseBranchRef].filter(Boolean)
  verify(!protectedRefs.includes(ref), 'Refusing to delete protected branch: ' + ref)
  const name = await ticketBranch(repo, branch)
  const wt = checkoutPath(path)
  verify(typeof root === 'string' && isAbsolute(root), 'The plugin worktree root must be absolute')
  const key = await pathKey(wt)
  verify(inside(await pathKey(root), key), 'Refusing a path outside the plugin worktree root: ' + wt)
  const worktrees = await worktreeList(repo)
  verify(
    key !== worktrees[0]?.key && key !== (await pathKey(rootOf(repo))),
    'Refusing to remove the main worktree: ' + wt,
  )
  const own = worktrees.find((w) => w.key === key)
  verify(!own || own.branch === ref, 'Worktree has another branch checked out: ' + wt)
  verify(
    !worktrees.some((w) => w.key !== key && w.branch === ref),
    'Ticket branch is checked out in another worktree: ' + ref,
  )
  const hasBranch = await localRefExists(repo, ref)
  if (!own && (await exists(wt))) return { status: 'skipped', reason: 'path is not a registered worktree: ' + wt }
  if (!own && !hasBranch) {
    await git(repo, 'worktree', 'prune')
    return { status: 'cleaned' }
  }
  const hasTarget = await localRefExists(repo, target)
  const ancestorRef = hasTarget
    ? target
    : mergedInto && (await localRefExists(repo, mergedInto))
      ? mergedInto
      : target
  if (hasBranch && !(await isAncestor(repo, await resolveRef(repo, ref), await resolveRef(repo, ancestorRef))))
    return { status: 'skipped', reason: 'ticket branch is not merged into ' + ancestorRef }
  if (own) {
    const reason = await localFilesReason(wt)
    if (reason) return { status: 'skipped', reason }
    await git(repo, 'worktree', 'remove', '--', wt)
  }
  if (hasBranch) {
    // -d checks a branch against its upstream; the integration branch (or merged base branch) is the one it merged into.
    await git(repo, 'branch', '--set-upstream-to=' + ancestorRef.replace(/^refs\/heads\//, ''), name)
    await git(repo, 'branch', '-d', name)
  }
  await git(repo, 'worktree', 'prune')
  return { status: 'cleaned' }
}

/** Whether a commit is reachable from a non-pin ref (branch, tag, or remote). */
async function reachableFromNonPinRef(repo, sha) {
  return Boolean(
    await git(
      repo, 'for-each-ref', '--count=1', '--format=%(refname)', '--contains', sha,
      'refs/heads', 'refs/tags', 'refs/remotes',
    ),
  )
}

/**
 * Whether a leftover checkout under probes/ or candidates/ may go: plugin-owned
 * (the private marker), detached, with no unfinished operation, every commit
 * still reachable from a non-pin ref (branch, tag, or remote), and no local
 * files (localFilesReason). Pins under refs/dsh-agent-teams/candidates/ do not
 * count as reachability so an unpublished candidate checkout is never removed
 * while leaving its pin orphaned. The answer is { status: 'removed' } or
 * { status: 'skipped', reason }.
 */
async function sweepCheckout(repo, wt, kind, registered, expectedSha) {
  const st = await exists(wt)
  if (!st) return { status: 'removed' }
  if (st.isSymbolicLink() || !st.isDirectory()) return { status: 'skipped', reason: 'not a real directory' }
  if (!registered.has(await pathKey(wt))) {
    // A directory Git no longer knows holds nothing of the plugin's: only an empty one is removed.
    if ((await readdir(wt)).length) return { status: 'skipped', reason: 'not a registered worktree: ' + wt }
    await rmdir(wt)
    return { status: 'removed' }
  }
  try {
    await checkoutInfo(repo, wt)
    await candidateOwner(wt, false, kind)
    const state = await workState(wt)
    if (state.branch !== null) return { status: 'skipped', reason: 'checkout is on a branch: ' + wt }
    if (expectedSha && state.head !== expectedSha) return { status: 'skipped', reason: 'verifier HEAD moved: ' + wt }
    if (state.inProgress) return { status: 'skipped', reason: 'unfinished Git operation: ' + wt }
    if (!state.clean) return { status: 'skipped', reason: 'worktree has uncommitted local files: ' + wt }
    if (!(await reachableFromNonPinRef(repo, state.head)))
      return { status: 'skipped', reason: 'HEAD is not reachable from any ref outside ' + pinPrefix + ': ' + wt }
    const reason = await localFilesReason(wt)
    if (reason) return { status: 'skipped', reason }
    await git(repo, 'worktree', 'remove', '--', wt)
    return { status: 'removed' }
  } catch (err) {
    return { status: 'skipped', reason: 'refused: ' + String(err?.message ?? err).slice(-500) }
  }
}

/**
 * Remove leftover probes, candidates, and confirmed-retired verifiers. A detached
 * verifier additionally requires a lease-bound exit record (its frozen SHA).
 * These directories may be left after an interrupted process or a release that was
 * refused while ignored files were there. Checkouts that are not plugin-owned,
 * hold local files or credentials, or could lose a commit stay. The caller must
 * make sure no probe or candidate of that run is in use. Never forces.
 * @returns [{ kind, path, status: 'removed' | 'skipped', reason? }]
 */
export async function sweepCheckouts(repo, runRoot, { retiredVerifiers = new Map() } = {}) {
  verify(typeof runRoot === 'string' && isAbsolute(runRoot), 'The run worktree root must be absolute')
  const results = []
  const rootKey = await pathKey(runRoot)
  const registered = new Set((await worktreeList(repo)).map((w) => w.key))
  for (const [dir, kind] of [['probes', 'probe'], ['candidates', 'candidate'], ['verifiers', 'verifier']]) {
    const parent = join(runRoot, dir)
    let names
    try {
      if (kind === 'verifier' && (await exists(parent))?.isSymbolicLink()) {
        results.push({ kind, path: parent, status: 'skipped', reason: 'not a real verifier directory' })
        continue
      }
      names = await readdir(parent)
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue
      throw err
    }
    for (const name of names.sort()) {
      const wt = join(parent, name)
      if (!inside(rootKey, await pathKey(wt)))
        results.push({ kind, path: wt, status: 'skipped', reason: 'outside the run worktree root' })
      else if (kind === 'verifier') {
        const sha = retiredVerifiers.get(wt)
        if (!sha) results.push({ kind, path: wt, status: 'skipped', reason: 'verifier exit is not confirmed' })
        else results.push({ kind, path: wt, ...(await sweepCheckout(repo, wt, 'probe', registered, sha)) })
      } else results.push({ kind, path: wt, ...(await sweepCheckout(repo, wt, kind, registered)) })
    }
  }
  if (results.some((r) => r.status === 'removed')) await git(repo, 'worktree', 'prune')
  return results
}

/** HEAD commits of every registered worktree of the repository, main one included. */
async function worktreeHeads(repo) {
  const heads = new Set()
  for (const record of (await worktreePorcelain(repo)).split('\0\0')) {
    const head = record.split('\0').find((f) => f.startsWith('HEAD '))?.slice('HEAD '.length)
    if (head && oidPattern.test(head)) heads.add(head)
  }
  return heads
}

/**
 * Drop candidate pins nothing needs any more. A pin is dropped only when its
 * commit is reachable from a branch, tag or remote ref (so no commit can be
 * lost: an integrated candidate whose pin deletion failed at publication) and
 * no registered worktree is checked out at it. A pin whose commit is not
 * reachable elsewhere may be a live candidate, an open publication intent or
 * unpublished work: it is reported and kept. Pins held by a checkout are left
 * to that checkout's own result. Never forces.
 *
 * Boundaries:
 * - `heads.has(sha)` checks HEAD of every registered worktree across the repo
 *   (so another run's active checkout at `sha` keeps the pin), but does not
 *   cover commits previously switched away from (those rely on reachability).
 * - `candidatePin(sha)` currently uses the flat shared namespace
 *   `refs/dsh-agent-teams/candidates/<sha>` with no runId segment; optional
 *   `{ prefix }` restricts sweeping to a validated sub-prefix inside
 *   `pinPrefix`, while full per-runId isolation requires writing runId-scoped
 *   refs in candidatePin and coordinator callers.
 * @returns [{ kind: 'pin', path: ref, status: 'removed' | 'skipped', reason? }]
 */
export async function sweepCandidatePins(repo, { prefix = pinPrefix } = {}) {
  verify(typeof prefix === 'string' && prefix.length > 0, 'Pin sweep prefix must be a non-empty string')
  const base = prefix.endsWith('/') ? prefix : prefix + '/'
  verify(base.startsWith(pinPrefix), 'Pin sweep prefix must be inside ' + pinPrefix)
  if (base !== pinPrefix) await git(repo, 'check-ref-format', base + '0'.repeat(40))
  const listed = await git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', base)
  const heads = await worktreeHeads(repo)
  const results = []
  for (const line of listed.split(/\r?\n/).filter(Boolean)) {
    const [ref, sha] = line.split(' ')
    if (ref !== base + sha || !oidPattern.test(sha)) {
      results.push({ kind: 'pin', path: ref, status: 'skipped', reason: 'not a pin this plugin created' })
      continue
    }
    if (heads.has(sha)) continue
    try {
      if (!(await reachableFromNonPinRef(repo, sha))) {
        results.push({ kind: 'pin', path: ref, status: 'skipped', reason: 'commit is not reachable from any branch or tag; kept' })
        continue
      }
      await git(repo, 'update-ref', '-d', ref, sha)
      results.push({ kind: 'pin', path: ref, status: 'removed' })
    } catch (err) {
      results.push({ kind: 'pin', path: ref, status: 'skipped', reason: 'refused: ' + String(err?.message ?? err).slice(-500) })
    }
  }
  return results
}

const isWindows = process.platform === 'win32'
// Inside a double-quoted cmd.exe token these still expand, escape or end the quote.
// The rest are rejected too, because batch scripts often re-expand %* unquoted.
const cmdMeta = /["%!^&|<>\r\n]/

function envValue(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name)
  return key ? env[key] : undefined
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isProgram(path) {
  if (!(await isFile(path))) return false
  if (isWindows) return true
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Absolute PATH entries only. Empty and relative entries are the current
// directory in disguise, and Windows also searches the child cwd before PATH.
function trustedPathDirs(env) {
  return (envValue(env, 'PATH') || '')
    .split(delimiter)
    .map((entry) => {
      const trimmed = entry.trim()
      return (isWindows ? trimmed.replace(/^"(.*)"$/, '$1') : trimmed).trim()
    })
    .filter((dir) => dir && isAbsolute(dir))
}

function pathexts(env, native) {
  if (!isWindows) return []
  return (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext && (!native || ext === '.com' || ext === '.exe'))
}

/**
 * Absolute path of the program argv[0] names. A bare name is looked up only in
 * absolute entries of the host PATH: never in cwd, and never in relative
 * entries such as "." that would resolve inside the candidate checkout. A name
 * that already contains a path separator is an explicit project script and
 * resolves against cwd. Missing programs fail loudly.
 * `native` limits Windows to .com/.exe, which execFile can start without a shell.
 */
export async function resolveProgram(command, cwd, env, { native = false } = {}) {
  const exts = pathexts(env, native)
  // Windows does not append PATHEXT when the name already contains a dot.
  const names = !isWindows || extname(command) ? [command] : exts.map((ext) => command + ext)
  const explicit = isAbsolute(command) || /[\\/]/.test(command)
  const dirs = explicit ? [cwd ?? process.cwd()] : trustedPathDirs(env)
  for (const dir of dirs) {
    for (const name of names) {
      const found = resolve(dir, name)
      if (!(await isProgram(found))) continue
      verify(isAbsolute(found), 'Resolved program is not absolute: ' + command)
      return found
    }
  }
  throw Object.assign(
    new Error(
      explicit
        ? 'Program not found: ' +
          command +
          (cwd && !isAbsolute(command) ? ' (relative to ' + cwd + ')' : '')
        : 'Program not found on the trusted host PATH (absolute entries only): ' + command,
    ),
    { code: 'ENOENT' },
  )
}

function quoteForCmd(arg) {
  verify(!cmdMeta.test(arg), 'Check argument contains a cmd.exe metacharacter ("%!^&|<>, CR or LF): ' + arg)
  // Double trailing backslashes so the closing quote survives CRT argv parsing downstream.
  return '"' + arg.replace(/(\\+)$/, '$1$1') + '"'
}

/** spawn() arguments; .cmd/.bat run via cmd.exe with strictly quoted, metacharacter-free tokens. */
async function checkCommand(argv, cwd, env) {
  const program = await resolveProgram(argv[0], cwd, env)
  if (!isWindows || !/\.(?:bat|cmd)$/i.test(program))
    return { file: program, args: argv.slice(1), verbatim: false }
  const line = [program, ...argv.slice(1)].map(quoteForCmd).join(' ')
  // A relative COMSPEC would be resolved inside the candidate checkout.
  const configured = envValue(env, 'COMSPEC')
  const comspec =
    configured && isAbsolute(configured)
      ? configured
      : join(envValue(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe')
  return { file: comspec, args: ['/d', '/s', '/v:off', '/c', '"' + line + '"'], verbatim: true }
}

function killTree(child) {
  if (!child.pid) return Promise.resolve()
  if (isWindows) {
    const root = envValue(process.env, 'SYSTEMROOT') || 'C:\\Windows'
    const taskkill = join(root, 'System32', 'taskkill.exe')
    return new Promise((done) =>
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (err) => {
        if (err) child.kill('SIGKILL')
        done()
      }),
    )
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
  return Promise.resolve()
}

/** Run one check; on abort or output overflow, kill its whole process tree and wait for stdio to close. */
function runCheck(command, { cwd, env, signal }) {
  return new Promise((done, fail) => {
    const child = spawn(command.file, command.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: command.verbatim,
      // POSIX: own process group, so process.kill(-pid) reaches every descendant.
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out = { stdout: '', stderr: '' }
    let error = null
    let killing = null
    const stop = (cause) => {
      error ??= cause
      killing ??= killTree(child)
    }
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8')
      child[name].on('data', (chunk) => {
        out[name] += chunk
        if (out[name].length > maxOutput) stop(new Error(name + ' maxBuffer length exceeded'))
      })
    }
    const onAbort = () => stop(signal.reason ?? new Error('aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    child.once('error', (err) => {
      error ??= err
    })
    child.once('close', async (code, signalName) => {
      signal.removeEventListener('abort', onAbort)
      await killing
      if (!error && code !== 0)
        error = new Error('Command exited with ' + (signalName ? 'signal ' + signalName : 'code ' + code))
      if (!error) return done(out)
      fail(Object.assign(new Error(error?.message ?? String(error), { cause: error }), out, { code }))
    })
  })
}

/** Sequential trusted argv checks. No shell expansion. Timeout or cancellation kills each command's whole process tree. */
export async function runChecks(cwd, checks, { signal, timeoutMs = 120_000 } = {}) {
  verify(Array.isArray(checks), 'Checks must be an array of argv arrays')
  verify(
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647,
    'Invalid check timeout',
  )
  signal?.throwIfAborted()
  const results = []
  for (const argv of checks) {
    verify(
      Array.isArray(argv) &&
        argv.length &&
        typeof argv[0] === 'string' &&
        argv[0].length &&
        argv.every((arg) => typeof arg === 'string' && !arg.includes('\0')),
      'Checks must use nonempty executable argv arrays',
    )
    signal?.throwIfAborted()
    const timer = AbortSignal.timeout(timeoutMs)
    const stop = signal ? AbortSignal.any([timer, signal]) : timer
    try {
      const env = envForCheckout()
      const output = await runCheck(await checkCommand(argv, cwd, env), { cwd, env, signal: stop })
      results.push({ argv: [...argv], stdout: output.stdout, stderr: output.stderr })
    } catch (cause) {
      const reason = timer.aborted ? 'timed out' : signal?.aborted ? 'was cancelled' : 'failed'
      const detail = String(cause.stderr || cause.stdout || cause.message).slice(-4096)
      throw new Error('Check ' + reason + ': ' + argv[0] + '\n' + detail, { cause })
    }
  }
  return results
}
