import { storageHistory } from './storage';
import { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GitLabDestination } from './gitlab';
import type { MirrorInput } from './mirror';

export interface Mirror extends MirrorInput { id: number }
export interface Run {
  id: number;
  mirror_id: number | null;
  source: string;
  project: string;
  status: 'queued' | 'syncing' | 'synced' | 'failed';
  stage: string | null;
  steps: string | null;
  strategy: string | null;
  upstream_bytes: number | null;
  read_bytes: number | null;
  write_bytes: number | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
  output: string | null;
  project_url: string | null;
}

interface DestinationRow extends GitLabDestination { account: string }

function encryptionKey(dir: string): Buffer {
  const path = join(dir, 'token.key');
  try {
    writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readFileSync(path);
}

export function openState(dir: string | null) {
  const db = new Database(dir === null ? ':memory:' : join(dir, 'mirror.sqlite3'), { strict: true });
  const key = dir === null ? randomBytes(32) : encryptionKey(dir);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS destination (
      id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL, token TEXT NOT NULL, account TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mirrors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, project TEXT NOT NULL COLLATE NOCASE UNIQUE
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER REFERENCES mirrors(id) ON DELETE SET NULL,
      source TEXT NOT NULL, project TEXT NOT NULL, status TEXT NOT NULL, stage TEXT,
      started_at TEXT NOT NULL, finished_at TEXT, error TEXT, output TEXT, project_url TEXT
    );
    CREATE INDEX IF NOT EXISTS runs_mirror ON runs(mirror_id, id DESC);
    CREATE INDEX IF NOT EXISTS runs_timeline ON runs(mirror_id, project, started_at DESC);
  `);

  if (!db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='steps'").get()) {
    db.exec('ALTER TABLE runs ADD COLUMN steps TEXT');
  }

  function encrypt(token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  function decrypt(value: string): string {
    const bytes = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }

  return {
    storage: storageHistory(db),
    interruptRuns() {
      db.run(`UPDATE runs SET status = 'failed', error = 'The server stopped before this sync finished.',
        finished_at = ? WHERE status IN ('queued', 'syncing')`, [new Date().toISOString()]);
    },
    publicDestination() {
      return db.query<Pick<DestinationRow, 'url' | 'account'>, []>('SELECT url, account FROM destination WHERE id = 1').get();
    },
    destination() {
      const row = db.query<DestinationRow, []>('SELECT url, token, account FROM destination WHERE id = 1').get();
      return row && { ...row, token: decrypt(row.token) };
    },
    saveDestination(destination: DestinationRow) {
      db.run(`INSERT INTO destination VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        url = excluded.url, token = excluded.token, account = excluded.account`,
      [destination.url, encrypt(destination.token), destination.account]);
    },
    mirrors() {
      return db.query<Mirror & { last_run_id: number | null; status: Run['status'] | null; started_at: string | null; error: string | null }, []>(`
        SELECT m.*, r.id AS last_run_id, r.status, r.started_at, r.finished_at, r.stage, r.error, substr(r.output, 1, 48) AS result FROM mirrors m LEFT JOIN runs r ON r.id = (
          SELECT id FROM runs WHERE mirror_id = m.id AND project = m.project ORDER BY id DESC LIMIT 1
        ) ORDER BY m.id
      `).all();
    },
    dashboard(now: number) {
      const since = new Date(now - 86_400_000).toISOString();
      const recent = db.query<Pick<Run, 'started_at' | 'status'>, [number, string, string]>(`
        SELECT started_at, status FROM runs WHERE mirror_id = ? AND project = ? AND started_at >= ?
        ORDER BY started_at DESC LIMIT 64
      `);
      return this.mirrors().map(m => ({ ...m, history: recent.all(m.id, m.project, since).reverse() }));
    },
    mirror(id: number) {
      return db.query<Mirror, [number]>('SELECT * FROM mirrors WHERE id = ?').get(id);
    },
    target(project: string) {
      return db.query<Mirror, [string]>('SELECT * FROM mirrors WHERE project = ?').get(project);
    },
    addMirror(input: MirrorInput) {
      return Number(db.run('INSERT INTO mirrors (source, project) VALUES (?, ?)', [input.source, input.project]).lastInsertRowid);
    },
    editMirror(id: number, project: string) {
      db.run('UPDATE mirrors SET project = ? WHERE id = ?', [project, id]);
    },
    removeMirror(id: number) {
      db.run('DELETE FROM mirrors WHERE id = ?', [id]);
    },
    runs(mirrorId: number | null, offset = 0) {
      return mirrorId === null
        ? db.query<Run, [number]>('SELECT r.*,t.strategy,t.source AS upstream_bytes,t.read AS read_bytes,t.write AS write_bytes FROM runs r LEFT JOIN transfers t ON t.run=r.id ORDER BY r.id DESC LIMIT 101 OFFSET ?').all(offset)
        : db.query<Run, [number, number]>('SELECT r.*,t.strategy,t.source AS upstream_bytes,t.read AS read_bytes,t.write AS write_bytes FROM runs r LEFT JOIN transfers t ON t.run=r.id WHERE mirror_id = ? ORDER BY r.id DESC LIMIT 101 OFFSET ?').all(mirrorId, offset);
    },
    queue(mirror: Mirror, startedAt = new Date().toISOString()) {
      return Number(db.run(`INSERT INTO runs (mirror_id, source, project, status, started_at) VALUES (?, ?, ?, 'queued', ?)`,
        [mirror.id, mirror.source, mirror.project, startedAt]).lastInsertRowid);
    },
    stage(id: number, stage: string | null) {
      db.run(`UPDATE runs SET status = 'syncing', stage = ?,
        steps = CASE WHEN ? IS NULL THEN NULL ELSE coalesce(steps || '|', '') || ? END WHERE id = ?`, [stage, stage, stage, id]);
    },
    finish(id: number, result: { projectUrl: string; output: string } | { error: string }, finishedAt = new Date().toISOString()) {
      const success = 'projectUrl' in result;
      db.run('UPDATE runs SET status = ?, finished_at = ?, error = ?, output = ?, project_url = ? WHERE id = ?', [
        success ? 'synced' : 'failed', finishedAt, success ? null : result.error,
        success ? result.output : null, success ? result.projectUrl : null, id,
      ]);
    },
  };
}
