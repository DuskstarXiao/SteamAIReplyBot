import * as fs from 'fs';
import * as path from 'path';
import { getDatabasePath } from '../utils/paths';

export interface DatabaseStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
}

export interface DatabaseConnection {
  exec(sql: string): void;
  prepare(sql: string): DatabaseStatement;
  transaction<T extends (...args: any[]) => any>(fn: T): T;
  close(): void;
}

export class AppDatabase {
  private db: DatabaseConnection;
  private dbPath: string;

  constructor(customPath?: string) {
    this.dbPath = customPath || getDatabasePath();
    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = this.initConnection();
    this.configurePragmas();
  }

  private initConnection(): DatabaseConnection {
    // 1. Try loading better-sqlite3 if native addon is available
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const BetterSqlite3 = require('better-sqlite3');
      const conn = new BetterSqlite3(this.dbPath);
      return conn;
    } catch (err: any) {
      // 2. Resilient built-in Node 24 node:sqlite with proper nested SAVEPOINT & IMMEDIATE transactions
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DatabaseSync } = require('node:sqlite');
        const syncDb = new DatabaseSync(this.dbPath);
        let txDepth = 0;

        return {
          exec: (sql: string) => syncDb.exec(sql),
          prepare: (sql: string) => syncDb.prepare(sql),
          transaction: <T extends (...args: any[]) => any>(fn: T): T => {
            return ((...args: any[]) => {
              const depth = txDepth;
              const spName = `sp_tx_${depth}`;
              if (depth === 0) {
                syncDb.exec('BEGIN IMMEDIATE');
              } else {
                syncDb.exec(`SAVEPOINT ${spName}`);
              }
              txDepth++;
              try {
                const res = fn(...args);
                txDepth--;
                if (depth === 0) {
                  syncDb.exec('COMMIT');
                } else {
                  syncDb.exec(`RELEASE SAVEPOINT ${spName}`);
                }
                return res;
              } catch (txErr) {
                txDepth = Math.max(0, txDepth - 1);
                try {
                  if (depth === 0) {
                    syncDb.exec('ROLLBACK');
                  } else {
                    syncDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
                    syncDb.exec(`RELEASE SAVEPOINT ${spName}`);
                  }
                } catch {
                  // Never mask the original transaction error if SQLite already auto-rolled back
                }
                throw txErr;
              }
            }) as T;
          },
          close: () => syncDb.close()
        };
      } catch (e2: any) {
        throw new Error(
          `Failed to initialize SQLite database. better-sqlite3 error: ${err.message}. node:sqlite error: ${e2.message}`
        );
      }
    }
  }

  private configurePragmas(): void {
    const pragmas = [
      'PRAGMA busy_timeout = 10000;',
      'PRAGMA temp_store = MEMORY;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA foreign_keys = ON;',
      'PRAGMA cache_size = -2000;'
    ];
    for (const p of pragmas) {
      try {
        this.db.exec(p);
      } catch (e: any) {
        console.warn(`[DB] Pragma warning (${p}):`, e.message);
      }
    }
  }

  public getConnection(): DatabaseConnection {
    return this.db;
  }

  public exec(sql: string): void {
    this.db.exec(sql);
  }

  public prepare(sql: string): DatabaseStatement {
    return this.db.prepare(sql);
  }

  public transaction<T extends (...args: any[]) => any>(fn: T): T {
    return this.db.transaction(fn);
  }

  public close(): void {
    try {
      this.db.close();
    } catch {
      // Ignore on shutdown
    }
  }

  public checkpointWal(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore transient busy/checkpoint errors
    }
  }
}
