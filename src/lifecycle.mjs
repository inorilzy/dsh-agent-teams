/** Read-only lifecycle projection; old ledgers simply have no worker telemetry. */
export function readWorkerLifecycles(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_lifecycle'").get()) return new Map()
  return new Map(db.prepare(`SELECT w.* FROM worker_lifecycle w JOIN tickets t
    ON t.id=w.ticketId AND t.attempt=w.attempt`).all().map((row) => [row.ticketId, { ...row }]))
}

/** Public telemetry contains no writable execution identity. */
export function publicWorkerLifecycle(row) {
  if (!row) return null
  const { lease, childId, ticketId, ...view } = row
  return view
}
