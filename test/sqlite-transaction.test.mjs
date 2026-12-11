import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { sqliteTransaction } from '../src/sqlite-transaction.mjs'

test('SQLite FULL keeps the first error after SQLite automatically rolls back', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA page_size=512; CREATE TABLE t(body); PRAGMA max_page_count=2;')
    assert.throws(() => sqliteTransaction(db, () => db.exec('INSERT INTO t VALUES(zeroblob(16384))')),
      (error) => error.errcode === 13 && /disk is full/.test(error.message))
    assert.equal(db.isTransaction, false)
  } finally { db.close() }
})

test('transaction cleanup does not mask the original failure', () => {
  const original = new Error('write failed')
  const db = { isTransaction: true, exec(sql) { if (sql === 'ROLLBACK') throw new Error('cleanup failed') } }
  assert.throws(() => sqliteTransaction(db, () => { throw original }), (error) => error === original)
})
