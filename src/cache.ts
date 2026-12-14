import type { Usage } from './storage';
import { Database } from 'bun:sqlite';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const day = 86_400_000;
const reserve = 64 * 1024 * 1024;
const keyPattern = /^[a-f0-9]{64}$/;

export function cacheKey(base: string, project: string) {
  return createHash('sha256').update(base.replace(/\/+$/, '') + '/' + project.toLowerCase()).digest('hex');
}

function limit(value: string, units: Record<string, number>, name: string) {
  if (value === 'unlimited') return Infinity;
  if (value === '0') return 0;
  const match = /^([1-9]\d*)([a-z]+)$/i.exec(value);
  const result = match && Number(match[1]) * units[match[2].toLowerCase()];
  if (!result || !Number.isSafeInteger(result)) throw new Error('Invalid ' + name + ': ' + value);
  return result;
}

export function cachePolicy(size = process.env.ECHO_CACHE_SIZE || '20GB', age = process.env.ECHO_CACHE_MAX_AGE || '30d') {
  const bytes = limit(size, { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 }, 'ECHO_CACHE_SIZE');
  const expiry = limit(age, { h: day / 24, d: day }, 'ECHO_CACHE_MAX_AGE');
  return { bytes, age: bytes === Infinity ? Infinity : expiry };
}

interface Entry { id: string; bytes: number; changed: number; heat: number; cost: number; fingerprint?: string }

// Discount older changes. Prefer entries that save more download time per byte.
export function priority(entry: Entry, now: number) {
  return entry.heat * 0.5 ** ((now - entry.changed) / (7 * day)) * entry.cost / entry.bytes;
}

async function directory(path: string) {
  try { return (await lstat(path)).isDirectory(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class RepositoryCache {
  readonly root: string;
  constructor(path: string, readonly policy = cachePolicy()) {
    this.root = resolve(path, 'echo-v1');
  }

  readonly inventory = new Map<string, Usage>();
  onChange?: (key: string, delta: number, reason: string) => void;

  update(id: string, entry: Usage | null, reason: string) {
    const delta = (entry?.bytes ?? 0) - (this.inventory.get(id)?.bytes ?? 0);
    if (entry) this.inventory.set(id, entry);
    else this.inventory.delete(id);
    if (delta && this.onChange) {
      try { this.onChange(id, delta, reason); }
      catch (error) { console.error('Could not record cache activity:', (error as Error).message); }
    }
  }

  async clearOne(id: string) {
    await this.exclusive(store => store.remove(id, 'Cleared'));
  }

  private session?: CacheStore;
  private targets = new Set<string>();
  private opening?: Promise<CacheStore>;

  // One process owns the cache. Its workers share the connection, but never
  // hold a metadata queue slot while waiting on network or Git operations.
  private async open() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!await directory(this.root)) throw new Error('Use a real directory for the ECHO cache.');
    // Keep the ownership lock separate so each completed job commits its own
    // index changes even while another worker is still transferring objects.
    const owner = new Database(join(this.root, 'owner.sqlite'));
    let db: Database | undefined;
    try {
      owner.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
      db = new Database(join(this.root, 'index.sqlite'));
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      db.exec('CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, bytes INTEGER, changed INTEGER, heat REAL, cost REAL, fingerprint TEXT)');
      db.exec('CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL)');
      db.exec('CREATE TABLE IF NOT EXISTS scopes (id TEXT PRIMARY KEY, scope TEXT NOT NULL)');
      return new CacheStore(this, db, owner);
    } catch (error) {
      db?.close();
      owner.close();
      if ((error as Error).message.includes('locked')) throw new Error('Cache is busy. Another ECHO operation is running.');
      throw error;
    }
  }

  async target<T>(key: string, action: (store: CacheStore) => Promise<T>) {
    if (key !== '*' && this.targets.has(key)) throw new Error('Another sync is already processing this project.');
    if (this.targets.has('*') || (key === '*' && this.targets.size)) throw new Error('Cache is busy.');
    this.targets.add(key);
    try {
      this.opening ??= this.open();
      this.session = await this.opening;
      return await action(this.session);
    } finally {
      this.targets.delete(key);
      if (!this.targets.size) {
        const session = this.session;
        this.session = undefined;
        this.opening = undefined;
        session?.close();
      }
    }
  }

  async exclusive<T>(action: (store: CacheStore) => Promise<T>) {
    return this.target('*', action);
  }

  async clearRepositories() {
    return this.exclusive(store => store.reconcile(new Set(), true));
  }

  async maintain(keep?: Set<string>) {
    return this.exclusive(store => store.reconcile(keep));
  }
}

class CacheStore {
  constructor(private cache: RepositoryCache, private db: Database, private owner: Database) {}

  private tail = Promise.resolve();
  private active = 0;

  close() {
    try { this.db.close(); }
    finally { this.owner.close(); }
  }

  private serial<T>(action: () => Promise<T>) {
    const result = this.tail.then(action);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async selectScope(id:string, scope:string, full:boolean) {
    const old = this.db.query<{scope:string},[string]>('SELECT scope FROM scopes WHERE id=?').get(id);
    if (old ? old.scope !== scope : !full) {
      await this.remove(id, 'Scope changed');
      this.db.run('DELETE FROM snapshots WHERE id=?', [id]);
    }
    if (old?.scope !== scope) this.db.run('INSERT OR REPLACE INTO scopes VALUES (?,?)',[id,scope]);
  }

  snapshot(id: string) {
    return this.db.query<{ fingerprint: string }, [string]>('SELECT fingerprint FROM snapshots WHERE id=?').get(id)?.fingerprint;
  }

  remember(id: string, fingerprint: string) {
    this.db.run('INSERT OR REPLACE INTO snapshots VALUES (?,?)', [id, fingerprint]);
  }

  private path(id: string) {
    if (!keyPattern.test(id)) throw new Error('Invalid cache key.');
    return join(this.cache.root, id + '.git');
  }

  private entries() {
    return this.db.query<Entry, []>('SELECT * FROM entries').all();
  }

  async remove(id: string, reason = 'Evicted') {
    await rm(this.path(id), { recursive: true, force: true });
    this.db.run('DELETE FROM entries WHERE id = ?', [id]);
    if (reason !== 'Working') this.cache.update(id, null, reason);
  }

  async reconcile(keep?: Set<string>, retainSnapshots = false) {
    const entries = this.entries();
    if (keep && !retainSnapshots) {
      for (const { id } of this.db.query<{id:string}, []>('SELECT id FROM snapshots UNION SELECT id FROM scopes').all()) {
        if (!keep.has(id)) {
          this.db.run('DELETE FROM snapshots WHERE id=?', [id]);
          this.db.run('DELETE FROM scopes WHERE id=?', [id]);
        }
      }
    }
    for (const { id, bytes, changed } of entries) this.cache.inventory.set(id, { bytes, changed });
    const known = new Set(entries.map(e => e.id));
    for (const name of await readdir(this.cache.root)) {
      const match = /^([a-f0-9]{64})\.(git|work)$/.exec(name);
      if (match && (match[2] === 'work' || !known.has(match[1]))) {
        await rm(join(this.cache.root, name), { recursive: true, force: true });
      }
    }
    for (const { id } of entries) {
      if ((keep && !keep.has(id)) || !await directory(this.path(id))) await this.remove(id, retainSnapshots ? 'Cleared' : 'Removed');
    }
    await this.trim();
  }

  private async free() {
    const fs = await statfs(this.cache.root);
    return fs.bavail * fs.bsize;
  }

  trim(required = 0) {
    return this.serial(() => this.evict(required));
  }

  private async evict(required = 0) {
    const now = Date.now();
    const { age, bytes } = this.cache.policy;
    const stats = this.db.query<{ total: number; oldest: number }, []>(
      'SELECT coalesce(sum(bytes), 0) AS total, min(changed) AS oldest FROM entries'
    ).get()!;
    let total = stats.total;
    let available = required ? await this.free() : Infinity;
    if (total <= bytes && (!total || now - stats.oldest < age) && available >= required) return;
    const entries = this.entries();
    // Expire old entries first so they cannot displace a still-useful cache.
    const rank = (e: Entry) => now - e.changed >= age ? -1 : priority(e, now);
    for (const entry of entries.sort((a, b) => rank(a) - rank(b))) {
      if (now - entry.changed < age && total <= bytes && available >= required) continue;
      await this.remove(entry.id, now - entry.changed >= age ? 'Expired' : 'Evicted');
      total -= entry.bytes;
      if (required) available = await this.free();
    }
    if (available < required) throw new Error('Insufficient disk space for Git sync. Free space on the cache volume.');
  }

  async workspace<T>(id: string, run: (path: string, fetched: (refs?: string) => void, warm: boolean) => Promise<T>) {
    const path = this.path(id);
    const work = join(this.cache.root, id + '.work');
    const previous = await this.serial(async () => {
      const entry = this.db.query<Entry, [string]>('SELECT * FROM entries WHERE id = ?').get(id);
      await rm(work, { recursive: true, force: true });
      const warm = entry && await directory(path);
      if (warm) await rename(path, work);
      else await mkdir(work, { mode: 0o700 });
      try {
        await this.remove(id, 'Working');
        await this.evict(reserve * (this.active + 1));
        this.active++;
        return warm ? entry : null;
      } catch (error) {
        this.cache.update(id, null, 'Discarded');
        await rm(work, { recursive: true, force: true });
        throw error;
      }
    });
    let retained = false;
    try {
      const start = Date.now();
      let elapsed = 0;
      let fingerprint = '';
      const result = await run(work, (refs = '') => {
        elapsed = Math.max(1, Date.now() - start);
        if (refs) fingerprint = createHash('sha256').update(refs).digest('hex');
      }, !!previous);
      const { bytes: budget, age } = this.cache.policy;
      if (budget && age) {
        const { stdout } = await exec('du', ['-sk', work], { env: { PATH: process.env.PATH, LC_ALL: 'C' } });
        const bytes = Number.parseInt(stdout, 10) * 1024;
        if (bytes > 0 && bytes <= budget) {
          await this.serial(async () => {
            if (await this.free() < reserve * this.active) return;
            const now = Date.now();
            // Repairing drift only on GitLab does not count as upstream activity.
            const same = previous && fingerprint && fingerprint === previous.fingerprint;
            const changed = same ? previous.changed : now;
            const heat = same ? previous.heat : 1 + (previous ? previous.heat * 0.5 ** ((now - previous.changed) / (7 * day)) : 0);
            await rename(work, path);
            this.db.run('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?)', [id, bytes, changed, heat, previous ? previous.cost : elapsed, fingerprint]);
            retained = true;
            this.cache.update(id, {bytes, changed}, previous ? 'Updated' : 'Cached');
            await this.evict();
          });
        }
      }
      return result;
    } catch (error) {
      if (error instanceof Error && /ENOSPC|no space left on device/i.test(error.message)) {
        throw new Error('Insufficient disk space for Git sync. Free space on the cache volume.');
      }
      throw error;
    } finally {
      if (!retained) this.cache.update(id, null, 'Discarded');
      this.active--;
      await rm(work, { recursive: true, force: true });
    }
  }
}
