import { randomUUID } from 'node:crypto'

export const mailboxLimits = Object.freeze({ text: 4000, threads: 256, pending: 8, ttlMs: 900000, maxTtlMs: 3600000 })

const schema = `
  CREATE TABLE IF NOT EXISTS mailbox (
    id TEXT PRIMARY KEY, requestKey TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
    question TEXT NOT NULL, answer TEXT, status TEXT NOT NULL CHECK(status IN ('pending','answered','expired','closed')),
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, answeredAt INTEGER, closedReason TEXT,
    UNIQUE(sender,requestKey)
  );
  CREATE TABLE IF NOT EXISTS mailbox_deliveries (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES mailbox(id), phase TEXT NOT NULL CHECK(phase IN ('ask','reply')),
    recipient TEXT NOT NULL, acknowledgedAt INTEGER, droppedReason TEXT, UNIQUE(threadId,phase)
  );
`

function requireValue(value, message) {
  if (!value) throw new Error(message)
}
function boundedText(value, field) {
  requireValue(typeof value === 'string' && value.trim() && !value.includes('\0'), field + ' must be non-empty text')
  requireValue(value.length <= mailboxLimits.text, field + ' exceeds ' + mailboxLimits.text + ' characters')
  return value
}
const sameActor = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const decode = (row) => ({ ...row, sender: JSON.parse(row.sender), recipient: JSON.parse(row.recipient) })
const publicActor = ({ kind, ticketId, attempt }) => kind === 'captain' ? { kind } : { kind, ticketId, attempt }

// The frozen child and lease are never model-supplied. They bind both reading
// and delivery to one execution, even if its logical ticket is retried later.
export function mailboxActor(db, { parentId, childId } = {}) {
  const meta = db.prepare('SELECT parentId,mode FROM run WHERE singleton=1').get()
  requireValue(meta?.parentId === parentId, 'Mailbox belongs to a different captain')
  if (!childId) return { kind: 'captain', parentId }
  const row = db.prepare('SELECT id,attempt,childId,lease,status FROM tickets WHERE childId=?').get(childId)
  requireValue(meta.mode !== 'cancelled' && row?.status === 'RUNNING' && row.lease, 'DAG worker no longer owns this attempt')
  return { kind: 'ticket', parentId, ticketId: row.id, attempt: row.attempt, childId, lease: row.lease }
}

function currentActor(db, actor) {
  const meta = db.prepare('SELECT parentId,mode FROM run WHERE singleton=1').get()
  if (!actor || meta?.parentId !== actor.parentId) return false
  if (actor.kind === 'captain') return true
  if (actor.kind !== 'ticket' || meta.mode === 'cancelled') return false
  const row = db.prepare('SELECT attempt,childId,lease,status FROM tickets WHERE id=?').get(actor.ticketId)
  return row?.status === 'RUNNING' && row.attempt === actor.attempt && row.childId === actor.childId && row.lease === actor.lease
}

function disposition(db, thread, now) {
  if (thread.status === 'expired' || thread.status === 'closed') return thread
  const mode = db.prepare('SELECT mode FROM run WHERE singleton=1').get()?.mode
  const stale = mode === 'cancelled' || !currentActor(db, thread.sender) || !currentActor(db, thread.recipient)
  if (stale) return { ...thread, status: 'closed', closedReason: 'A participant attempt ended or the run was cancelled' }
  // An answer already durably acknowledged is historical evidence, not pending
  // work. An unreceived answer still expires rather than waking a late worker.
  const pending = db.prepare('SELECT 1 FROM mailbox_deliveries WHERE threadId=? AND acknowledgedAt IS NULL AND droppedReason IS NULL').get(thread.id)
  if (thread.expiresAt <= now && (thread.status === 'pending' || pending)) {
    return { ...thread, status: 'expired', closedReason: 'Mailbox request expired' }
  }
  return thread
}

function present(db, thread) {
  const deliveries = db.prepare('SELECT phase,acknowledgedAt,droppedReason FROM mailbox_deliveries WHERE threadId=? ORDER BY rowid').all(thread.id)
  return {
    id: thread.id, requestKey: thread.requestKey, sender: publicActor(thread.sender), recipient: publicActor(thread.recipient),
    question: thread.question, answer: thread.answer, status: thread.status,
    createdAt: thread.createdAt, expiresAt: thread.expiresAt, answeredAt: thread.answeredAt, closedReason: thread.closedReason,
    deliveries: deliveries.map((d) => {
      const droppedReason = d.droppedReason ?? (d.acknowledgedAt === null && ['expired', 'closed'].includes(thread.status) ? thread.closedReason : null)
      return { ...d, droppedReason, status: d.acknowledgedAt !== null ? 'delivered' : droppedReason ? 'dropped' : 'pending' }
    }),
  }
}

// Read-only dashboards derive expiry/stale status using the same rules as the
// writer; opening an older ledger must not require a schema upgrade.
export function readMailbox(db, now = Date.now()) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mailbox'").get()) return []
  return db.prepare('SELECT * FROM mailbox ORDER BY rowid').all().map((r) => present(db, disposition(db, decode(r), now)))
}

export function mailboxSummaries(threads) {
  return threads.map((thread) => ({
    ...thread,
    question: thread.question.slice(0, 300), answer: thread.answer?.slice(0, 300) ?? null,
    truncated: thread.question.length > 300 || (thread.answer?.length ?? 0) > 300,
  }))
}

export class TicketMailbox {
  #db
  constructor(db) {
    this.#db = db
    db.exec(schema)
  }
  #transaction(work) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      this.#db.exec('COMMIT')
      return value
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }
  #get(id) {
    const row = this.#db.prepare('SELECT * FROM mailbox WHERE id=?').get(id)
    return row ? decode(row) : null
  }
  #event(type, thread, message) {
    const ticket = thread.sender.kind === 'ticket' ? thread.sender : thread.recipient
    this.#db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?)').run(
      randomUUID(), type, ticket.ticketId ?? null, ticket.attempt ?? null, message, JSON.stringify({ threadId: thread.id }), Date.now(),
    )
  }
  #refresh(now) {
    for (const row of this.#db.prepare("SELECT * FROM mailbox WHERE status IN ('pending','answered')").all()) {
      const thread = disposition(this.#db, decode(row), now)
      if (thread.status === row.status) continue
      this.#db.prepare('UPDATE mailbox SET status=?,closedReason=? WHERE id=?').run(thread.status, thread.closedReason, row.id)
      this.#db.prepare('UPDATE mailbox_deliveries SET droppedReason=? WHERE threadId=? AND acknowledgedAt IS NULL AND droppedReason IS NULL').run(thread.closedReason, row.id)
      this.#event('mailbox_' + thread.status, thread, thread.closedReason)
    }
  }
  actor(identity) { return mailboxActor(this.#db, identity) }
  ask(actor, { to, requestKey, question, ttlMs = mailboxLimits.ttlMs }, now = Date.now()) {
    boundedText(question, 'question')
    requireValue(typeof requestKey === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(requestKey), 'requestKey must be 1–80 letters, numbers, dots, hyphens or underscores')
    requireValue(Number.isInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= mailboxLimits.maxTtlMs, 'ttlMs must be 1000..3600000')
    return this.#transaction(() => {
      this.#refresh(now)
      requireValue(currentActor(this.#db, actor), 'Mailbox caller no longer owns this attempt')
      const meta = this.#db.prepare('SELECT mode,parentId FROM run WHERE singleton=1').get()
      requireValue(meta.mode === 'active' || meta.mode === 'paused', 'Mailbox requires an approved, non-cancelled run')
      const existing = this.#db.prepare('SELECT * FROM mailbox WHERE sender=? AND requestKey=?').get(JSON.stringify(actor), requestKey)
      if (existing) {
        const saved = decode(existing)
        requireValue((saved.recipient.kind === 'captain' ? 'captain' : saved.recipient.ticketId) === to && saved.question === question && saved.expiresAt - saved.createdAt === ttlMs, 'requestKey was already used for a different request')
        return present(this.#db, saved)
      }
      let recipient
      if (to === 'captain') recipient = { kind: 'captain', parentId: meta.parentId }
      else {
        requireValue(typeof to === 'string', 'to must be captain or a running ticket ID')
        const row = this.#db.prepare('SELECT childId,status FROM tickets WHERE id=?').get(to)
        requireValue(row?.status === 'RUNNING' && row.childId, 'Recipient ticket must be running')
        recipient = mailboxActor(this.#db, { parentId: meta.parentId, childId: row.childId })
      }
      requireValue(!sameActor(actor, recipient), 'Cannot ask yourself')
      requireValue(this.#db.prepare("SELECT COUNT(*) AS n FROM mailbox m WHERE m.status='pending' OR (m.status='answered' AND EXISTS (SELECT 1 FROM mailbox_deliveries d WHERE d.threadId=m.id AND d.acknowledgedAt IS NULL AND d.droppedReason IS NULL))").get().n < mailboxLimits.threads, 'Run mailbox thread limit reached')
      for (const participant of [actor, recipient]) {
        if (participant.kind !== 'ticket') continue
        const encoded = JSON.stringify(participant)
        const count = this.#db.prepare("SELECT COUNT(*) AS n FROM mailbox m WHERE (sender=? OR recipient=?) AND (status='pending' OR (status='answered' AND EXISTS (SELECT 1 FROM mailbox_deliveries d WHERE d.threadId=m.id AND d.acknowledgedAt IS NULL AND d.droppedReason IS NULL)))").get(encoded, encoded).n
        requireValue(count < mailboxLimits.pending, 'Worker attempt has too many pending mailbox requests')
      }
      const id = randomUUID()
      this.#db.prepare("INSERT INTO mailbox(id,requestKey,sender,recipient,question,status,createdAt,expiresAt) VALUES (?,?,?,?,?,'pending',?,?)").run(id, requestKey, JSON.stringify(actor), JSON.stringify(recipient), question, now, now + ttlMs)
      this.#db.prepare("INSERT INTO mailbox_deliveries(id,threadId,phase,recipient) VALUES (?,?,'ask',?)").run(randomUUID(), id, JSON.stringify(recipient))
      const thread = this.#get(id)
      this.#event('mailbox_asked', thread, 'Asynchronous ticket question queued')
      return present(this.#db, thread)
    })
  }
  reply(actor, { id, answer }, now = Date.now()) {
    boundedText(answer, 'answer')
    return this.#transaction(() => {
      this.#refresh(now)
      requireValue(currentActor(this.#db, actor), 'Mailbox caller no longer owns this attempt')
      const thread = this.#get(id)
      requireValue(thread && sameActor(actor, thread.recipient), 'Only the original recipient can reply to this thread')
      requireValue(thread.status === 'pending' || thread.status === 'answered', 'Mailbox thread is ' + thread.status)
      if (thread.answer !== null) {
        requireValue(thread.answer === answer, 'Thread already has a different answer')
        return present(this.#db, thread)
      }
      this.#db.prepare("UPDATE mailbox SET answer=?,answeredAt=?,status='answered' WHERE id=?").run(answer, now, id)
      // A reply proves the recipient read the question (possibly via dag_mailbox).
      this.#db.prepare("UPDATE mailbox_deliveries SET acknowledgedAt=COALESCE(acknowledgedAt,?) WHERE threadId=? AND phase='ask'").run(now, id)
      this.#db.prepare("INSERT INTO mailbox_deliveries(id,threadId,phase,recipient) VALUES (?,?,'reply',?)").run(randomUUID(), id, JSON.stringify(thread.sender))
      const updated = this.#get(id)
      this.#event('mailbox_replied', updated, 'Asynchronous ticket answer queued')
      return present(this.#db, updated)
    })
  }
  list(actor, { id, offset = 0, limit = 20 } = {}, now = Date.now()) {
    requireValue(currentActor(this.#db, actor), 'Mailbox caller no longer owns this attempt')
    requireValue(Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 50, 'Mailbox page requires offset >= 0 and limit 1..50')
    this.#transaction(() => this.#refresh(now))
    const rows = this.#db.prepare('SELECT * FROM mailbox ORDER BY rowid DESC').all().map(decode)
      .filter((r) => actor.kind === 'captain' || sameActor(actor, r.sender) || sameActor(actor, r.recipient))
    if (id !== undefined) {
      const thread = rows.find((r) => r.id === id)
      requireValue(thread, 'Unknown mailbox thread for this caller')
      return { threads: [present(this.#db, thread)], total: 1 }
    }
    return { threads: rows.slice(offset, offset + limit).map((r) => present(this.#db, r)), total: rows.length, offset, limit }
  }
  pending(now = Date.now()) {
    this.#transaction(() => this.#refresh(now))
    return this.#db.prepare('SELECT * FROM mailbox_deliveries WHERE acknowledgedAt IS NULL AND droppedReason IS NULL ORDER BY rowid').all()
      .map((r) => ({ ...r, recipient: JSON.parse(r.recipient), thread: present(this.#db, this.#get(r.threadId)) }))
  }
  current(id, now = Date.now()) {
    const row = this.#db.prepare('SELECT * FROM mailbox_deliveries WHERE id=?').get(id)
    if (!row || row.acknowledgedAt !== null || row.droppedReason !== null) return false
    const thread = this.#get(row.threadId)
    const status = disposition(this.#db, thread, now).status
    return status === 'pending' || status === 'answered'
  }
  acknowledge(id, now = Date.now()) {
    return this.#transaction(() => {
      this.#refresh(now)
      if (!this.current(id, now)) return false
      return this.#db.prepare('UPDATE mailbox_deliveries SET acknowledgedAt=? WHERE id=? AND acknowledgedAt IS NULL AND droppedReason IS NULL').run(now, id).changes === 1
    })
  }
  nextExpiry() {
    return this.#db.prepare("SELECT MIN(m.expiresAt) AS at FROM mailbox m WHERE m.status='pending' OR (m.status='answered' AND EXISTS (SELECT 1 FROM mailbox_deliveries d WHERE d.threadId=m.id AND d.acknowledgedAt IS NULL AND d.droppedReason IS NULL))").get().at
  }
  summaries(now = Date.now()) { return mailboxSummaries(readMailbox(this.#db, now)) }
}
