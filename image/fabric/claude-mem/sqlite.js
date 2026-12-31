// SPDX-License-Identifier: Apache-2.0
// The subset of bun:sqlite used by the pinned Claude-Mem store and search.
import { DatabaseSync } from 'node:sqlite';

export class Database extends DatabaseSync {
  get inTransaction() {
    return this.isTransaction;
  }

  prepare(sql) {
    const statement = super.prepare(sql);
    statement.finalize = statement.close;
    statement.safeIntegers = (enabled = true) => {
      statement.setReadBigInts(enabled);
      return statement;
    };
    statement.values = (...args) => {
      statement.setReturnArrays(true);
      try {
        return statement.all(...args);
      } finally {
        statement.setReturnArrays(false);
      }
    };
    return statement;
  }

  query(sql) {
    return this.prepare(sql);
  }

  run(sql, bindings) {
    if (bindings === undefined) return this.exec(sql);
    const statement = this.prepare(sql);
    try {
      return statement.run(...bindings);
    } finally {
      statement.close();
    }
  }

  transaction(fn) {
    const invoke = (begin, args) => {
      const nested = this.isTransaction;
      this.exec(nested ? 'SAVEPOINT cmem' : begin);
      try {
        const result = fn(...args);
        this.exec(nested ? 'RELEASE cmem' : 'COMMIT');
        return result;
      } catch (error) {
        if (this.isTransaction) {
          this.exec(nested ? 'ROLLBACK TO cmem; RELEASE cmem' : 'ROLLBACK');
        }
        throw error;
      }
    };
    const run = (...args) => invoke('BEGIN', args);
    run.immediate = (...args) => invoke('BEGIN IMMEDIATE', args);
    return run;
  }
}
export const SQLiteError = Error;
