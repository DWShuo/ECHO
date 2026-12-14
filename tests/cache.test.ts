import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, mkdir, readdir, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { cachePolicy, RepositoryCache, priority } from '../src/cache';

const dirs: string[] = [];
async function fixture(size = '20GB') {
  const path = await mkdtemp(join(tmpdir(), 'echo-storage-'));
  dirs.push(path);
  const cache = new RepositoryCache(path, cachePolicy(size, '30d'));
  await cache.maintain();
  return cache;
}
afterEach(async () => {
  for (const path of dirs.splice(0)) await rm(path, { recursive: true, force: true });
});
const a = 'a'.repeat(64), b = 'b'.repeat(64);
const list = async (c: RepositoryCache) => (await readdir(c.root)).filter(f => /\.(work|git)$/.test(f));
const save = (c: RepositoryCache, key: string) => c.exclusive(store => store.workspace(key, async (path, fetched) => {
  await writeFile(join(path, 'objects'), Buffer.alloc(8192, 1));
  fetched();
}));

test('strict units, disabled retention and unlimited mode', () => {
  expect(cachePolicy('20GB', '30d')).toEqual({ bytes: 20e9, age: 2592000000 });
  expect(cachePolicy('unlimited', '1h').age).toBe(Infinity);
  expect(cachePolicy('0', '1h')).toEqual({ bytes: 0, age: 3600000 });
  for (const bad of ['1', '-1GB', '20.5GB', '1GBjunk', '999999999999999GB']) {
    expect(() => cachePolicy(bad, '30d')).toThrow();
  }
  expect(() => cachePolicy('1GB', '30m')).toThrow();
});

test('frequency, recency, cold fetch cost and size affect retention', () => {
  const entry = { id:a, heat:1, changed:0, bytes:100, cost:10 };
  for (const delta of [{ heat:2 }, { cost:20 }, { bytes:50 }, { changed:86400000 }]) {
    expect(priority({...entry,...delta}, 86400000)).toBeGreaterThan(priority(entry, 86400000));
  }
});

test('reuses warm workspace, evicts lower value entries, expires without reads refreshing age', async () => {
  const cache = await fixture();
  await save(cache,a);
  await cache.exclusive(store => store.workspace(a, async (path, fetched) => {
    expect((await readFile(join(path, 'objects'))).length).toBe(8192);
    fetched();
  }));
  await save(cache,b);
  const db = new Database(join(cache.root,'index.sqlite'));
  const row = db.query('SELECT bytes, heat FROM entries WHERE id=?').get(a) as {bytes:number;heat:number};
  expect(row.heat).toBeGreaterThan(1);
  db.run('UPDATE entries SET cost=1');
  cache.policy.bytes = row.bytes;
  await cache.maintain();
  expect(await list(cache)).toEqual([a+'.git']);
  db.run('UPDATE entries SET changed=0');
  db.close();
  await cache.maintain();
  expect(await list(cache)).toEqual([]);
});

test('oversize and zero retention clean up work even when fetching fails', async () => {
  for (const size of ['0', '1B']) {
    const cache = await fixture(size);
    await save(cache,a);
    expect(await list(cache)).toEqual([]);
    await expect(cache.exclusive(s => s.workspace(a, async () => { throw new Error('ENOSPC'); }))).rejects.toThrow('Insufficient disk space');
    expect(await list(cache)).toEqual([]);
  }
});

test('active workspace cannot be swept by another writer', async () => {
  const cache = await fixture();
  await cache.exclusive(s => s.workspace(a, async (path, fetched) => {
    await expect(cache.maintain(new Set())).rejects.toThrow(/locked|busy/i);
    await expect(new RepositoryCache(dirs[0]).maintain()).rejects.toThrow(/locked|busy/i);
    await writeFile(join(path,'objects'),'data');
    fetched();
  }));
  expect(await list(cache)).toEqual([a+'.git']);
});

test('restart reconciles orphans and interrupted work, leaving unrelated paths untouched', async () => {
  const cache = await fixture();
  await save(cache,a);
  const safe = join(cache.root,'unrelated');
  await mkdir(safe);
  await writeFile(join(safe,'keep'),'intact');
  await symlink(safe,join(cache.root,b+'.git'));
  await mkdir(join(cache.root,b+'.work'));
  await cache.maintain(new Set());
  expect(await list(cache)).toEqual([]);
  expect(await readFile(join(safe,'keep'),'utf8')).toBe('intact');
  await rm(cache.root,{recursive:true});
  await save(cache,b);
  expect(await list(cache)).toEqual([b+'.git']);
});

test('insufficient space fails before Git runs', async () => {
  const cache = await fixture();
  await expect(cache.exclusive(s => s.trim(Number.MAX_SAFE_INTEGER))).rejects.toThrow('Insufficient disk space');
});

test('two workspaces overlap, duplicate jobs and cleanup are blocked, retention stays bounded', async () => {
  const cache = await fixture('100KB');
  let signal!: () => void;
  const ready = new Promise<void>(resolve => { signal = resolve; });
  const first = cache.target(a, store => store.workspace(a, async (path, fetched) => {
    await writeFile(join(path,'one'), Buffer.alloc(70000,1));
    signal();
    await second;
    expect((await readFile(join(path,'one'))).length).toBe(70000);
    fetched();
  }));
  const second = ready.then(async () => {
    await expect(cache.target(a, async () => {})).rejects.toThrow('Another sync');
    await expect(cache.maintain(new Set())).rejects.toThrow('busy');
    await cache.target(b, store => store.workspace(b, async (path, fetched) => {
      await writeFile(join(path,'two'), Buffer.alloc(70000,1));
      fetched();
    }));
  });
  await Promise.all([first,second]);
  expect(await list(cache)).toHaveLength(1);
});
