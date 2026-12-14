import { Database } from 'bun:sqlite';
import { settings, type Managed } from './src/scope';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { httpUrl, validateProjectPath } from './src/gitlab';
import { RepositoryCache } from './src/cache';
import { WorkerPool } from './src/workers';
import { rebuildMode, syncMirror, type MirrorInput } from './src/mirror';

interface Config {
  gitlabUrl: string;
  dataDir?: string;
  mirrors: MirrorInput[];
}

async function main(): Promise<void> {
  const [file, selectedProject, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error('Usage: bun run cli.ts config.json [namespace/project]');
  const token = process.env.GITLAB_TOKEN;
  if (!token?.trim()) throw new Error('Set GITLAB_TOKEN in the environment.');

  const config = JSON.parse(await readFile(file, 'utf8')) as Config;
  if (typeof config?.gitlabUrl !== 'string' || !Array.isArray(config.mirrors) ||
      (config.dataDir !== undefined && typeof config.dataDir !== 'string')) {
    throw new Error('Config requires gitlabUrl and a mirrors array. dataDir is optional.');
  }
  httpUrl(config.gitlabUrl);
  const projectNames = new Set<string>();
  for (const mirror of config.mirrors) {
    if (typeof mirror?.source !== 'string' || typeof mirror.project !== 'string') {
      throw new Error('Each mirror requires a source URL and a GitLab project path.');
    }
    mirror.settings = settings(mirror.settings);
    httpUrl(mirror.source);
    validateProjectPath(mirror.project);
    const key = mirror.project.toLowerCase();
    if (projectNames.has(key)) throw new Error(`Duplicate target project ${mirror.project}.`);
    projectNames.add(key);
  }

  const mirrors = selectedProject ? config.mirrors.filter((mirror) => mirror.project === selectedProject) : config.mirrors;
  if (!mirrors.length) throw new Error('No matching mirror in the config.');
  const persistent = resolve(dirname(file), config.dataDir ?? 'data');
  const dataDir = process.env.ECHO_CACHE_DIR || persistent;
  await mkdir(persistent, {recursive:true, mode:0o700});
  const db = new Database(resolve(persistent,'managed.sqlite3'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
  db.exec('CREATE TABLE IF NOT EXISTS ownership (target TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const pool = new WorkerPool();
  rebuildMode();
  const cache = new RepositoryCache(dataDir);
  await cache.maintain();
  await Promise.all(mirrors.map(mirror => pool.run(async () => {
    try {
      const key = JSON.stringify([config.gitlabUrl,mirror.project.toLowerCase(),mirror.source]);
      const prior = db.query<{value:string},[string]>('SELECT value FROM ownership WHERE target=?').get(key);
      const managed:Managed = prior ? JSON.parse(prior.value) : {refs:[]};
      const result = await syncMirror({ url: config.gitlabUrl, token }, mirror, cache, undefined, managed, next=>{
        const value = JSON.stringify(next);
        if (value !== prior?.value) db.run('INSERT OR REPLACE INTO ownership VALUES (?,?)',[key,value]);
      });
      console.log(JSON.stringify({ status: 'synced', ...result }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ status: 'failed', project: mirror.project, error: message }));
      process.exitCode = 1;
    }
  })));
  db.close();
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
