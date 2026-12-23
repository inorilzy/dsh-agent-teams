// Which verification checks a candidate needs, from the files it changes, and
// which tickets declare overlapping files. Pure: no I/O, so the coordinator, the
// dashboard, the simulation and the tests share one rule set.

/** Ticket kinds that run strictly read-only without Git commits or merge-lane traffic. */
export const READ_ONLY_KINDS = Object.freeze(new Set(['readonly', 'read-only', 'review', 'audit', 'explore']))

/**
 * Built-in presets that default to detached read-only execution when a ticket
 * omits an explicit `kind` and declares no Git-worktree deliverables or checks.
 * `verifier` is excluded: terminal verifiers become `finalVerifier` JSON-receipt
 * probes via `prepareFinalPlan`, while non-final verifiers run real commands in
 * a worktree and settle via `DAG-Outcome: done | no_changes`.
 */
export const AUTO_READ_ONLY_AGENT_KINDS = Object.freeze({
  reviewer: 'review',
  auditor: 'audit',
  explorer: 'explore',
})

/** Whether a ticket (or kind string) is read-only. */
export function isReadOnlyTicket(ticket) {
  const kind = typeof ticket === 'string' ? ticket : ticket?.kind
  return typeof kind === 'string' && READ_ONLY_KINDS.has(kind)
}

export function assertFinalVerifierKind(ticket) {
  const kind = typeof ticket.kind === 'string' && ticket.kind.trim().toLowerCase()
  if (isReadOnlyTicket(kind)) {
    throw new TypeError(ticket.id + ': read-only ticket (' + kind + ') cannot be a final verifier. Set final_verifier: false and use a separate final verifier.')
  }
}

/**
 * Resolve `{ kind, kindInferred }` for a raw or normalized ticket definition.
 *
 * Contract for downstream normalization, approval reassignment, and PlanReview:
 * - An explicit non-empty `kind` (`!ticket?.kindInferred`) always wins as
 *   `{ kind: lower, kindInferred: false }` and is never overwritten on owner change.
 * - When `kind` is omitted/blank, or `ticket?.kindInferred === true` is being
 *   re-evaluated after an owner change, infer `AUTO_READ_ONLY_AGENT_KINDS[agent]`
 *   only when `!isFinal && !hasFiles && !hasProduces && !hasVerify` (ignoring
 *   synthesized `report.md` when `kindInferred === true` so `reviewer <-> implementer`
 *   reassignment toggles cleanly before implicit `report.md` synthesis).
 */
export function inferTicketKind(ticket) {
  if (typeof ticket?.kind === 'string' && ticket.kind.trim() && !ticket?.kindInferred) {
    return { kind: ticket.kind.trim().toLowerCase(), kindInferred: false }
  }
  const isFinal = Boolean(ticket?.finalVerifier || ticket?.final_verifier)
  const hasFiles = Array.isArray(ticket?.files) && ticket.files.some((f) => typeof f === 'string' && f.trim())
  const rawProduces = Array.isArray(ticket?.produces) ? ticket.produces : []
  const userProduces = ticket?.kindInferred
    ? rawProduces.filter((p) => (typeof p === 'string' ? p : p?.name) !== 'report.md')
    : rawProduces
  const hasProduces = userProduces.length > 0
  const hasVerify = Array.isArray(ticket?.verify) && ticket.verify.length > 0
  const agent = typeof ticket?.agent === 'string' ? ticket.agent.trim() : ''
  const mapped = Object.hasOwn(AUTO_READ_ONLY_AGENT_KINDS, agent) ? AUTO_READ_ONLY_AGENT_KINDS[agent] : undefined
  if (!isFinal && !hasFiles && !hasProduces && !hasVerify && mapped) {
    return { kind: mapped, kindInferred: true }
  }
  return { kind: undefined, kindInferred: false }
}

/**
 * Compile a path glob into a matcher over '/'-separated repository paths:
 * (path) => boolean, true when the whole path matches. Supports ** (any
 * depth, including none when followed by /), * and ? (within one path
 * segment) and {a,b} alternatives (nestable). Written here instead of
 * path.matchesGlob, which still prints an experimental warning on Node 22.
 * A glob without a slash matches only at the repository root (*.md is not
 * docs/a.md); write **\/*.md for any depth.
 *
 * The matcher simulates an NFA over the path, so it runs in O(path length x
 * glob length) whatever the wildcards: no regular expression, no backtracking.
 * Only the glob's length is capped, to keep a pasted blob from being compiled.
 */
const globLengthLimit = 200

export function compileGlob(glob) {
  if (typeof glob !== 'string' || !glob.trim() || glob.includes('\0'))
    throw new TypeError('a file glob must be non-empty text')
  if (glob.length > globLengthLimit)
    throw new TypeError('a file glob must be at most ' + globLengthLimit + ' characters')
  const states = []
  const start = build(glob, states.push({ op: 'match' }) - 1, states)
  return (path) => run(states, start, String(path))
}

// NFA states: { op: 'char', c, next } | { op: 'any', slash, next } (one code
// unit; slash=false excludes '/', as ? and * do) | { op: 'dot', next } (one
// code unit but not a line terminator, as . in a regular expression: what **
// has always matched) | { op: 'split', a, b } | { op: 'match' }. Built back to
// front so every piece knows what follows it; a {} group shares that
// continuation across its alternatives, so the NFA stays linear in the glob.
function build(glob, next, states) {
  const add = (state) => states.push(state) - 1
  const items = []
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          items.push({ kind: 'dirs' })
        } else items.push({ kind: 'dots' })
      } else items.push({ kind: 'star' })
    } else if (c === '?') items.push({ kind: 'one' })
    else if (c === '{') {
      const end = closing(glob, i)
      // An unmatched brace is a literal character, as in most shells.
      if (end < 0) items.push({ kind: 'char', c })
      else {
        items.push({ kind: 'group', parts: alternatives(glob.slice(i + 1, end)) })
        i = end
      }
    } else items.push({ kind: 'char', c })
  }
  let entry = next
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'char') entry = add({ op: 'char', c: item.c, next: entry })
    else if (item.kind === 'one') entry = add({ op: 'any', slash: false, next: entry })
    else if (item.kind === 'star') {
      const loop = add(null)
      states[loop] = { op: 'split', a: add({ op: 'any', slash: false, next: loop }), b: entry }
      entry = loop
    } else if (item.kind === 'dots') {
      const loop = add(null)
      states[loop] = { op: 'split', a: add({ op: 'dot', next: loop }), b: entry }
      entry = loop
    } else if (item.kind === 'dirs') {
      // (?:.*/)?  — any run of directories, or none.
      const loop = add(null)
      states[loop] = { op: 'split', a: add({ op: 'dot', next: loop }), b: add({ op: 'char', c: '/', next: entry }) }
      entry = add({ op: 'split', a: loop, b: entry })
    } else {
      const tails = item.parts.map((part) => build(part, entry, states))
      entry = tails.reduceRight((rest, head) => (rest === null ? head : add({ op: 'split', a: head, b: rest })), null)
    }
  }
  return entry
}

function run(states, start, path) {
  const mark = new Int32Array(states.length).fill(-1)
  let now = [], later = []
  // Follow split states (no input consumed) and keep the rest in the set.
  const enter = (id, set, stamp) => {
    const stack = [id]
    while (stack.length) {
      const at = stack.pop()
      if (mark[at] === stamp) continue
      mark[at] = stamp
      const state = states[at]
      if (state.op === 'split') stack.push(state.b, state.a)
      else set.push(at)
    }
  }
  enter(start, now, 0)
  for (let i = 0; i < path.length && now.length; i++) {
    const c = path[i]
    later.length = 0
    for (const at of now) {
      const state = states[at]
      if (state.op === 'char' ? state.c === c
        : state.op === 'any' ? state.slash || c !== '/'
        : state.op === 'dot' && c !== '\n' && c !== '\r' && c !== '\u2028' && c !== '\u2029') enter(state.next, later, i + 1)
    }
    ;[now, later] = [later, now]
  }
  return now.some((at) => states[at].op === 'match')
}

function closing(glob, open) {
  let depth = 0
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === '{') depth++
    else if (glob[i] === '}' && --depth === 0) return i
  }
  return -1
}

function alternatives(body) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') depth++
    else if (body[i] === '}') depth--
    else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  parts.push(body.slice(start))
  return parts
}

// Braces are expanded before segments are compared, so only * and ? are wildcards here.
const wild = /[*?]/
// Brace expansion past this many alternatives is treated as matching anything,
// so a pathological glob widens a warning instead of stalling dag_run.
const expandLimit = 64

// The alternatives a glob stands for, or null past expandLimit. An unmatched
// brace is literal and the braces after it still expand, as in translate().
function expand(glob, from = 0) {
  let open = glob.indexOf('{', from)
  while (open >= 0 && closing(glob, open) < 0) open = glob.indexOf('{', open + 1)
  if (open < 0) return [glob]
  const end = closing(glob, open)
  const out = []
  for (const part of alternatives(glob.slice(open + 1, end))) {
    // Rescanned from open: the expanded part may hold nested braces.
    const rest = expand(glob.slice(0, open) + part + glob.slice(end + 1), open)
    if (rest === null) return null
    for (const item of rest) {
      out.push(item)
      if (out.length > expandLimit) return null
    }
  }
  return out
}

// Whether two single path segments can name the same segment. Exact for
// literals and for a literal against a pattern; for two patterns it compares
// the literal text before the first and after the last wildcard, which can
// report an overlap that does not exist but never misses one.
function segmentsMeet(a, b) {
  const aw = wild.test(a),
    bw = wild.test(b)
  if (!aw && !bw) return a === b
  if (!aw) return compileGlob(b)(a)
  if (!bw) return compileGlob(a)(b)
  const head = (s) => s.slice(0, s.search(/[*?]/))
  const tail = (s) => s.slice(Math.max(s.lastIndexOf('*'), s.lastIndexOf('?')) + 1)
  const [ha, hb, ta, tb] = [head(a), head(b), tail(a), tail(b)]
  return (ha.startsWith(hb) || hb.startsWith(ha)) && (ta.endsWith(tb) || tb.endsWith(ta))
}

// Memoized on (i, j): without it several ** segments backtrack exponentially.
function pathsMeet(a, b) {
  const seen = new Map()
  const meet = (i, j) => {
    const key = i * (b.length + 1) + j
    if (seen.has(key)) return seen.get(key)
    let result
    if (i === a.length && j === b.length) result = true
    else if (a[i] === '**') result = meet(i + 1, j) || (j < b.length && meet(i, j + 1))
    else if (b[j] === '**') result = meet(i, j + 1) || (i < a.length && meet(i + 1, j))
    else if (i === a.length || j === b.length) result = false
    // ** inside a segment (a**b) crosses separators; assume it can match.
    else if (a[i].includes('**') || b[j].includes('**')) result = true
    else result = segmentsMeet(a[i], b[j]) && meet(i + 1, j + 1)
    seen.set(key, result)
    return result
  }
  return meet(0, 0)
}

/** Whether two file globs (compileGlob syntax) can name a common path. */
export function globsOverlap(a, b) {
  if (a === b) return true
  const left = expand(a),
    right = expand(b)
  if (!left || !right) return true
  return left.some((x) => right.some((y) => pathsMeet(x.split('/'), y.split('/'))))
}

/**
 * Ticket pairs that declare overlapping files and may run at the same time.
 * A warning for the captain and the plan review, never a refusal: two tickets
 * that edit different parts of one file often merge cleanly.
 * @param tickets - [{ id, dependsOn, files?, status? }] in plan order.
 * @returns [{ tickets: [a, b], files: [glob or 'globA ↔ globB'] }]; a pair
 *   ordered by a transitive dependency, a ticket without files, and a ticket
 *   already integrated or cancelled are left out.
 */
export function fileOverlaps(tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]))
  const ancestors = new Map()
  const above = (id, trail = new Set()) => {
    if (ancestors.has(id)) return ancestors.get(id)
    const set = new Set()
    if (trail.has(id)) return set
    trail.add(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      set.add(dep)
      for (const up of above(dep, trail)) set.add(up)
    }
    ancestors.set(id, set)
    return set
  }
  const open = tickets.filter(
    (t) =>
      !isReadOnlyTicket(t) &&
      Array.isArray(t.files) &&
      t.files.length &&
      t.status !== 'INTEGRATED' &&
      t.status !== 'CANCELLED',
  )
  const out = []
  for (let i = 0; i < open.length; i++) {
    for (let j = i + 1; j < open.length; j++) {
      const a = open[i],
        b = open[j]
      if (above(a.id).has(b.id) || above(b.id).has(a.id)) continue
      const files = []
      for (const x of a.files)
        for (const y of b.files) {
          if (!globsOverlap(x, y)) continue
          const label = x === y ? x : x + ' ↔ ' + y
          if (!files.includes(label)) files.push(label)
        }
      if (files.length) out.push({ tickets: [a.id, b.id], files })
    }
  }
  return out
}

/** Changed paths no glob in files covers, in changed order. */
export function undeclaredFiles(files, changed) {
  const patterns = files.map(compileGlob)
  return changed.filter((f) => !patterns.some((p) => p(f)))
}

/**
 * Pick the checks a candidate must run.
 * @param checkIds - the accumulated check IDs, in run order.
 * @param checkMeta - { id: { files: glob[], fast } }; an ID without files always runs.
 * @param changedFiles - paths the candidate changes, or null when unknown.
 * @returns { run, skipped, fallback } with run and skipped in checkIds order;
 *   fallback names why everything runs ('no-diff', 'unclaimed:<file>') or is null.
 */
export function selectChecks(checkIds, checkMeta, changedFiles) {
  const ids = [...checkIds]
  if (!Array.isArray(changedFiles) || !changedFiles.length) return { run: ids, skipped: [], fallback: 'no-diff' }
  const scoped = new Map()
  for (const id of ids) {
    const files = checkMeta && Object.hasOwn(checkMeta, id) ? checkMeta[id]?.files : undefined
    if (Array.isArray(files) && files.length) scoped.set(id, files.map(compileGlob))
  }
  const claims = (patterns, file) => patterns.some((p) => p(file))
  // With no check that always runs, a change no declared glob covers would go
  // entirely unverified: run everything instead.
  if (ids.length && scoped.size === ids.length) {
    const unclaimed = changedFiles.find((f) => ![...scoped.values()].some((patterns) => claims(patterns, f)))
    if (unclaimed !== undefined) return { run: ids, skipped: [], fallback: 'unclaimed:' + unclaimed }
  }
  const run = []
  const skipped = []
  for (const id of ids) {
    const patterns = scoped.get(id)
    if (!patterns || changedFiles.some((f) => claims(patterns, f))) run.push(id)
    else skipped.push(id)
  }
  return { run, skipped, fallback: null }
}

const NO_CHANGE_INTENT_PATTERNS = [
  // Explicit outcome token or whole-repo/generic no-change phrasing (EN)
  /\bDAG-Outcome\s*:\s*no_changes\b/i,
  /\bno_changes\b/i,
  /\bno\s+(?:code|repo(?:sitory)?|file|tracked(?:\s+file)?|source|git)\s+changes?\b/i,
  /\bno\s+changes\b(?:\s+to\s+(?:the\s+)?(?:repo(?:sitory)?|codebase|code|any\s+files?|files?|tracked\s+files?|working\s+tree)\b(?!\s+(?:outside|except|other\s+than)\b)|(?!\s+(?:to|in|on|for|outside|except)\b))/i,
  /\bno\s+(?:git\s+)?commits?\b(?:\s+(?:needed|required|expected|intended|planned|allowed|permitted)\b|(?=\s*(?:$|[.,;:!?)\]\-\u2014\n]|(?:and|or)\b)))/i,
  /\b(?:do\s+not|don['’]t|must\s+not|should\s+not|never)\s+(?:create|make)\s+(?:a\s+|any\s+)?(?:git\s+)?commits?\b/i,
  /\b(?:do\s+not|don['’]t|must\s+not|should\s+not|never)\s+(?:git\s+)?commit\b(?:\s+(?:anything|any\s+(?:changes?|files?|code)|changes?|to\s+(?:git|the\s+repo(?:sitory)?))\b|(?=\s*(?:$|[.,;:!?)\]\-\u2014\n]|(?:and|or)\b)))/i,
  /\b(?:do\s+not|don['’]t|must\s+not|should\s+not|never)\s+make\s+(?:any\s+)?(?:code\s+|repo(?:sitory)?\s+|file\s+)?changes?\b(?!\s+(?:to|in|on|outside|except)\b)/i,
  /\b(?:do\s+not|don['’]t|must\s+not|should\s+not|never)\s+(?:edit|modify|change)(?:\s*(?:\/|or)\s*(?:edit|modify|change))*(?:\s+(?:anything|any\s+(?:tracked\s+|source\s+|repo(?:sitory)?\s+)?(?:files?|code|changes?)|(?:the\s+)?(?:repo(?:sitory)?|codebase|working\s+tree|tracked\s+files?|source\s+files?|source\s+code|repo(?:sitory)?\s+files?|code|files?))\b(?!\s+(?:outside|except|other\s+than|under\b|in\s+(?!this\s+(?:ticket|task|run|step)\b|the\s+repo(?:sitory)?\b)))|(?=\s*(?:$|[.,;:!?)\]\-\u2014\n]|(?:and|or)\b)))/i,
  /\bwithout\s+(?:(?:creating|making)\s+(?:a\s+|any\s+)?(?:git\s+)?commits?|committing\b(?:\s+(?:anything|any\s+(?:changes?|files?|code)|changes?|to\s+(?:git|the\s+repo(?:sitory)?))\b|(?=\s*(?:$|[.,;:!?)\]\-\u2014\n]|(?:and|or)\b)))|making\s+(?:any\s+)?(?:code\s+|repo(?:sitory)?\s+|file\s+)?changes?\b(?!\s+(?:to|in|on|outside|except)\b)|(?:modifying|editing|changing)(?:\s*(?:\/|or)\s*(?:modifying|editing|changing))*\s+(?:anything|any\s+(?:tracked\s+|source\s+|repo(?:sitory)?\s+)?(?:files?|code|changes?)|(?:the\s+)?(?:repo(?:sitory)?|codebase|working\s+tree|tracked\s+files?|source\s+files?|source\s+code|repo(?:sitory)?\s+files?|code|files?))\b(?!\s+(?:outside|except|other\s+than|under\b|in\s+(?!this\s+(?:ticket|task|run|step)\b|the\s+repo(?:sitory)?\b))))/i,
  /\b(?:read|diagnostic|diagnostics|verify|verification|reproduce|repro|inspect|inspection|check|probe|audit|review|analysis|triage)[\s-]+only\b/i,
  /\breadonly\s+(?:check|inspection|audit|review|probe|diagnostic|diagnostics|analysis|task|ticket|mode|run|pass|verification)\b/i,
  /\bfor\s+(?:diagnosis|diagnostics|inspection|verification|reproduction|triage|investigation)\s+only\b/i,
  // Explicit no-change / diagnostic-only phrasing (ZH)
  /(?:不要?|不得|无需|不需要|勿)(?:修改|改动|编辑|变更)(?:(?:任何)?(?:(?:仓库|代码库|源码|项目)(?:里的?|中的?)?(?:任何)?(?:文件|代码)?|受跟踪(?:的)?文件|代码|文件)(?!外|以外|之外)|任何(?:文件|代码|仓库|内容|改动|变更)|(?=$|[\n，。；、！？,.!?;:）)\]」』]))/,
  /(?:不要?|不得|无需|不需要|勿|不产生)(?:git\s*)?提交(?:(?:任何)?(?:仓库|代码库|代码|文件|改动|变更|记录)|(?=$|[\n，。；、！？,.!?;:）)\]」』]|并|或|只|仅))/i,
  /(?:无需|不需要|不做|不产生)(?:任何)?(?:仓库|代码|文件)?(?:改动|修改|变更|提交)/,
  /无(?:仓库|代码|文件)(?:改动|修改|变更|提交)/,
  /仅(?:做|进行|作)?(?:诊断|排查|检查|验证|验收|复现|只读|分析|审查|审计|探索|调查)/,
  /只(?:做|进行)(?:诊断|排查|检查|验证|验收|复现|分析|审查|审计|探索|调查)/,
  /只读/,
]

function hasNoChangeIntent(ticket) {
  const text = [ticket?.title, ticket?.prompt].filter((s) => typeof s === 'string' && s.trim()).join('\n')
  return Boolean(text) && NO_CHANGE_INTENT_PATTERNS.some((re) => re.test(text))
}

/**
 * Early non-blocking configuration warnings for ordinary code tickets that
 * appear misconfigured (for example, diagnostic/no-change tasks submitted as
 * code tickets, or code tickets declaring none of `files`, `produces`, or
 * `verify`). Emits at most one actionable warning string per ticket.
 * @param tickets - raw or normalized ticket definitions.
 * @returns {string[]}
 */
export function ticketConfigWarnings(tickets) {
  if (!Array.isArray(tickets) || !tickets.length) return []
  const warnings = []
  for (const t of tickets) {
    if (!t || typeof t !== 'object') continue
    const agent = typeof t.agent === 'string' ? t.agent.trim() : ''
    if (
      t.finalVerifier ||
      t.final_verifier ||
      isReadOnlyTicket(t) ||
      isReadOnlyTicket(inferTicketKind(t).kind) ||
      agent === 'verifier'
    ) {
      continue
    }
    const prefix = typeof t.id === 'string' && t.id.trim() ? t.id.trim() + ': ' : ''
    if (hasNoChangeIntent(t)) {
      warnings.push(
        prefix +
          'looks like a no-change or diagnostic task configured as a code ticket. Code tickets require a Git commit (declaring no_changes enters NEEDS_ATTENTION); use a read-only kind ("review"|"audit"|"explore"|"readonly") for no-shell inspection, or non-final agent: "verifier" for shell/command diagnostics supporting no_changes (set final_verifier: false if terminal in dag_run).',
      )
      continue
    }
    const hasFiles = Array.isArray(t.files) && t.files.some((f) => typeof f === 'string' && f.trim())
    const hasProduces = Array.isArray(t.produces) && t.produces.length > 0
    const hasVerify = Array.isArray(t.verify) && t.verify.length > 0
    if (!hasFiles && !hasProduces && !hasVerify) {
      warnings.push(
        prefix +
          'code ticket declares no files, produces, or verify. Declare files if this ticket will commit repository changes, or switch to a read-only kind or non-final agent: "verifier" if no Git commit is intended.',
      )
    }
  }
  return warnings
}
