import type { DatabaseSync } from 'node:sqlite';
import type { CaseSql } from './case-sql.js';

export function nodeCaseSql(db: DatabaseSync): CaseSql {
  return {
    one: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    write: (sql, ...args) => { db.prepare(sql).run(...args); },
    transaction: run => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
