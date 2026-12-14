import type { Database } from 'bun:sqlite';

export const day = 86_400_000;
export type Usage = { bytes: number; changed: number };
export interface Transfer {
  strategy: string;
  source: number | null;
  read: number | null;
  write: number | null;
}

// Only the application database owns history. The disposable index can disappear.
export function storageHistory(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS observed (
      mirror INTEGER PRIMARY KEY REFERENCES mirrors(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL, changed INTEGER
    );
    CREATE TABLE IF NOT EXISTS cache_events (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, mirror INTEGER, project TEXT,
      reason TEXT NOT NULL, delta INTEGER NOT NULL, total INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cache_time ON cache_events(at);
    CREATE TABLE IF NOT EXISTS transfers (
      run INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, at INTEGER NOT NULL,
      strategy TEXT NOT NULL, source INTEGER, read INTEGER, write INTEGER
    );
    CREATE INDEX IF NOT EXISTS transfer_time ON transfers(at);
  `);
  return {
    observe(id: number, fingerprint: string, now = Date.now()) {
      db.run(`INSERT INTO observed(mirror,fingerprint) VALUES (?,?)
        ON CONFLICT(mirror) DO UPDATE SET fingerprint=excluded.fingerprint,changed=?
        WHERE observed.fingerprint != excluded.fingerprint`, [id, fingerprint, now]);
    },
    changes() {
      return new Map(db.query<{mirror:number; changed:number}, []>('SELECT mirror,changed FROM observed WHERE changed IS NOT NULL').all().map(r => [r.mirror,r.changed]));
    },
    transfer(run: number, t: Transfer, at = Date.now()) {
      db.run('INSERT INTO transfers VALUES (?,?,?,?,?,?)', [run, at, t.strategy, t.source, t.read, t.write]);
    },
    record(total: number, delta: number, reason: string, mirror?: {id: number; project: string}, at = Date.now()) {
      db.run('INSERT INTO cache_events(at,mirror,project,reason,delta,total) VALUES (?,?,?,?,?,?)',
        [at, mirror?.id ?? null, mirror?.project ?? null, reason, delta, total]);
    },
    prune(now: number) {
      // Preserve the most recent point before the window as its opening value.
      db.run('DELETE FROM cache_events WHERE id < (SELECT max(id) FROM cache_events WHERE at < ?)', [now - 7 * day]);
    },
    report(now: number) {
      const since = now - 7 * day;
      const samples = db.query(`SELECT at,total FROM cache_events WHERE id IN (
        SELECT max(id) FROM cache_events WHERE at >= ? GROUP BY CAST(at / 900000 AS INTEGER)
        UNION SELECT max(id) FROM cache_events WHERE at < ?
      ) ORDER BY at,id`).all(since, since);
      const events = db.query(`SELECT at,mirror,project,reason,delta FROM cache_events
        WHERE at >= ? AND reason != 'Baseline' ORDER BY id DESC LIMIT 30`).all(since);
      const stats = db.query<{ hits: number; attempts: number }, [number]>(`
        SELECT count(*) AS attempts, count(*) FILTER (WHERE strategy='incremental') AS hits
        FROM transfers WHERE at >= ? AND strategy IN ('incremental','upstream','gitlab')`).get(since);
      const latest = db.query<{id:number; strategy:string}, []>(`SELECT m.id,t.strategy FROM mirrors m
        JOIN transfers t ON t.run=(SELECT r.id FROM runs r JOIN transfers x ON x.run=r.id
          WHERE r.mirror_id=m.id AND r.project=m.project AND x.strategy IN ('incremental','upstream','gitlab')
          ORDER BY r.id DESC LIMIT 1)`).all();
      return { samples, events, stats, latest };
    },
  };
}
