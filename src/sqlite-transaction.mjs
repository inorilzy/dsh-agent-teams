export function sqliteTransaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    db.exec('COMMIT')
    return value
  } catch (error) {
    // SQLITE_FULL and other SQLite errors can already have rolled back.
    // Cleanup errors must never replace the first failure.
    try {
      if (db.isTransaction) db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}
