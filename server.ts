import { validPolicy, validMinutes, type Trigger } from './src/schedule';
import { editor, sample, RequestError } from './src/editor';
import { settings, plan } from './src/scope';
import { adminAccess, AdminError } from './src/admin';
import { accessPolicy, allowDestination } from './src/access';
import { demoState, simulateSync, demoInventory } from './src/demo';
import { mkdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitLabError, GitLab, httpUrl, validateProjectPath, type GitLabDestination } from './src/gitlab';
import { cacheKey, RepositoryCache } from './src/cache';
import { workerCount, WorkerPool } from './src/workers';
import { rebuildMode, syncMirror } from './src/mirror';
import { openState, type Mirror } from './src/state';

const demo = process.argv.includes('--demo');
const port = Number(process.env.MIRROR_PORT ?? (demo ? 4367 : 4321));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set MIRROR_PORT to a valid TCP port.');
const hostname = process.env.MIRROR_HOST || '127.0.0.1';
const dataDir = resolve(process.env.MIRROR_DATA_DIR ?? join(import.meta.dir, 'data', 'web'));
if (!demo || hostname !== '127.0.0.1' || process.env.ECHO_ORIGIN) await mkdir(dataDir, { recursive: true, mode: 0o700 });
const authorize = accessPolicy(hostname, port, process.env.ECHO_ORIGIN);
const admin = demo && hostname === '127.0.0.1' && !process.env.ECHO_ORIGIN
  ? null : adminAccess(dataDir, process.env.ECHO_ORIGIN?.startsWith('https:') ?? false);
const state = demo ? demoState() : openState(dataDir);
const pool = new WorkerPool();
const busy = new Set<number>();
let cleanupPending = false;
rebuildMode();
const cacheDir = resolve(process.env.ECHO_CACHE_DIR || dataDir + '-cache');
const cache = demo ? null : new RepositoryCache(cacheDir);
const inventory = cache?.inventory ?? demoInventory(state);
const totalBytes = () => [...inventory.values()].reduce((sum, entry) => sum + entry.bytes, 0);
const inventoryOwners = new Map<string, Mirror>();
// Serialize housekeeping with the web queue, including requests arriving during cleanup.
let cacheTail = Promise.resolve();
function serialized<T>(task: () => Promise<T>) {
  const next = cacheTail.then(task);
  cacheTail = next.then(() => {}, () => {});
  return next;
}
function maintainCache() {
  const base = state.publicDestination()?.url;
  if (!cache) return Promise.resolve();
  return serialized(async () => {
    const keep = new Set<string>();
    if (base) for (const m of state.mirrors()) {
      const key = cacheKey(base, m.project);
      keep.add(key);
      inventoryOwners.set(key, m);
    }
    await cache.maintain(keep);
    for (const key of inventoryOwners.keys()) if (!keep.has(key)) inventoryOwners.delete(key);
    state.storage.prune(Date.now());
  });
}
if (cache) {
  await maintainCache();
  state.storage.record(totalBytes(), 0, 'Baseline');
  cache.onChange = (key, delta, reason) => {
    state.storage.record(totalBytes(), delta, reason, inventoryOwners.get(key));
  };
  setInterval(() => {
    if (!busy.size) maintainCache().catch(error => console.error('Cache maintenance failed:', error.message));
  }, 3600_000).unref();
}

// Read the in-memory inventory without querying storage history on every dashboard poll.
function cacheSummary() {
  return { used: totalBytes(), limit: cache ? cache.policy.bytes : 20e9 };
}

const assets = new Map([
  ['/', Bun.file(join(import.meta.dir, 'web', 'index.html'))],
  ['/schedule.js', Bun.file(join(import.meta.dir,'web','schedule.js'))],
  ['/editor.js', Bun.file(join(import.meta.dir,'web','editor.js'))],
  ['/editor.css', Bun.file(join(import.meta.dir,'web','editor.css'))],
  ['/app.js', Bun.file(join(import.meta.dir, 'web', 'app.js'))],
  ['/styles.css', Bun.file(join(import.meta.dir, 'web', 'styles.css'))],
  ['/favicon.ico', Bun.file(join(import.meta.dir, 'web', 'favicon.ico'), { type: 'image/x-icon' })],
  ['/deck.png', Bun.file(join(import.meta.dir, 'web', 'deck.png'))],
]);

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function sessionResponse(cookie: string) {
  return Response.json({ ok: true }, { headers: { ...headers, 'Set-Cookie': cookie } });
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    throw new RequestError('Send JSON for this request.', 415);
  }
  const value: unknown = await request.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError('Enter valid JSON.');
  return value as Record<string, unknown>;
}

function field(value: unknown, label: string, max = 2048): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new RequestError(`Enter a valid ${label}.`);
  return value.trim();
}

function parsedUrl(value: unknown, label: string): URL {
  try { return httpUrl(field(value, label)); }
  catch { throw new RequestError(`Enter a valid HTTP(S) ${label} without credentials or extra URL parameters.`); }
}

function projectPath(value: unknown, id?: number): string {
  const path = field(value, 'GitLab project path', 512);
  try { validateProjectPath(path); }
  catch (error) { throw new RequestError((error as Error).message); }
  const existing = state.target(path);
  if (existing && existing.id !== id) throw new RequestError('A mirror already uses this project path.', 409);
  return path;
}

function destination() {
  const configured = state.destination();
  if (!configured) throw new RequestError('Connect a GitLab destination first.', 409);
  if (!demo && !allowDestination(httpUrl(configured.url), process.env.ECHO_HTTP_GITLAB)) {
    throw new RequestError('This HTTP destination requires an explicit ECHO_HTTP_GITLAB setting.', 403);
  }
  return configured;
}

// Probe independently of polling. Discard responses from a replaced destination.
let probeVersion = 0;
async function sampleHealth() {
  const version = ++probeVersion;
  if (!cache) return;
  const disk = await statfs(cache.root).catch(() => null);
  if (version !== probeVersion) return;
  if (disk) state.status.filesystem(disk);
  if (!state.publicDestination()) return;
  try {
    await new GitLab(destination()).account();
    if (version === probeVersion) state.status.gitlab(null);
  } catch (error) {
    if (version !== probeVersion) return;
    const auth = error instanceof GitLabError && [401,403].includes(error.status);
    state.status.gitlab(auth ? 'authentication.failed' : 'gitlab.unavailable');
  }
}
function monitor() {
  void sampleHealth().catch(() => console.error('Status check failed.'));
}

function dispatchDue() {
  const capacity = workerCount() - busy.size;
  if (capacity <= 0) return;
  try {
    const due = state.schedule.due(Date.now(),workerCount()).filter(task=>!busy.has(task.mirror));
    if (!due.length) return;
    const target = destination();
    for (const task of due.slice(0,capacity)) {
      const mirror = state.mirror(task.mirror);
      if (mirror) enqueue(mirror,target,task.attempt ? 'retry' : 'scheduled',task.attempt);
    }
  } catch (error) {
    console.error('Schedule dispatch failed:',error instanceof RequestError ? error.message : 'Check local state.');
  }
}

function enqueue(mirror: Mirror, target: GitLabDestination, trigger:Trigger='manual', attempt=0) {
  if (busy.has(mirror.id)) return null;
  const id = state.queue(mirror,undefined,trigger,attempt);
  inventoryOwners.set(cacheKey(target.url, mirror.project), mirror);
  busy.add(mirror.id);
  void pool.run(async () => {
    try {
      await cacheTail;
      state.stage(id, null);
      const onStage = (stage: string) => state.stage(id, stage);
      const result = cache ? await syncMirror(target, mirror, cache, onStage, state.managed(mirror.id),
        (managed,visibility)=>state.record(mirror.id,managed,visibility)) : {...await simulateSync(onStage),digest:null};
      if (demo) {
        const config=settings(mirror.settings);
        state.record(mirror.id,{projectId:mirror.id,refs:[...plan(config,sample()).refs]},config.visibility);
      }
      state.finish(id, { projectUrl: result.projectUrl, output: result.pushOutput.slice(0, 8000) });
      if (result.digest!==null) {
        try {
          state.storage.observe(mirror.id, result.digest);
          state.storage.transfer(id, result.transfer ??
            { strategy: result.outcome === 'unchanged' ? 'unchanged' : 'default', source: 0, read: 0, write: 0 });
        } catch (error) {
          console.error('Could not record transfer statistics:', (error as Error).message);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The sync failed.';
      state.finish(id, { error: message.replaceAll(target.token, '***').slice(0, 2000) });
    } finally {
      busy.delete(mirror.id);
      if (!busy.size && cleanupPending) {
        cleanupPending = false;
        await cleanup();
      }
      setImmediate(dispatchDue);
    }
  });
  return id;
}

function cleanup() {
  return maintainCache().catch(error => console.error('Cache cleanup failed:', error.message));
}

function editorError(error:unknown) {
  if (error instanceof RequestError) return error;
  const message=error instanceof Error ? error.message : 'Check the source URL and GitLab access.';
  return new RequestError(message.replaceAll(destination().token,'***').slice(0,600));
}

async function api(request: Request, url: URL) {
  const { pathname: path, searchParams } = url;
  const { method } = request;
  if (path === '/api/v1/status' && method === 'GET' && !demo) {
    return Response.json(state.status.snapshot(), {
      headers: { ...headers, 'Access-Control-Allow-Origin': '*' },
    });
  }
  if (admin) {
    if (method === 'POST' && path === '/api/session/logout') {
      return sessionResponse(admin.logout(request));
    }
    if (method === 'POST' && path === '/api/session/setup') {
      return sessionResponse(await admin.update(request, await body(request), true));
    }
    if (method === 'POST' && path === '/api/session/login') {
      return sessionResponse(await admin.login(request, (await body(request)).password));
    }
    if (!(await admin.authenticated(request))) {
      return json({ error: 'Sign in to ECHO.', setup: admin.needsSetup() }, 401);
    }
    if (method === 'POST' && path === '/api/session/password') {
      return sessionResponse(await admin.update(request, await body(request), false));
    }
  }
  if (method==='POST' && path==='/api/schedule') {
    const input=await body(request);
    if (input.revision!==state.schedule.policy().revision)
      throw new RequestError('Schedule changed. Reload before saving.',409);
    if ('mirror' in input) {
      const {mirror,minutes}=input;
      if (typeof mirror!=='number' || !Number.isSafeInteger(mirror) || !state.mirror(mirror))
        throw new RequestError('Mirror not found.',404);
      if (minutes!==null && minutes!==0 && !validMinutes(minutes))
        throw new RequestError('Use 1 to 43200 minutes, inherit or manual only.');
      state.schedule.override(mirror,minutes);
    } else {
      if (!validPolicy(input)) throw new RequestError('Check the interval, stagger and retry settings.');
      if (input.enabled && !demo) destination();
      state.schedule.save(input);
    }
    return json(state.schedule.policy());
  }
  const configPath=path.match(/^\/api\/mirrors\/(\d+)\/config$/);
  if (configPath || ['/api/discover','/api/check','/api/namespaces','/api/defaults'].includes(path)) {
    const actions=editor(state,destination(),demo);
    try {
      if (method==='GET' && configPath) return json(await actions.config(Number(configPath[1])));
      if (method==='GET' && path==='/api/namespaces') return json(await actions.namespaces());
      if (method==='POST') {
        const input=await body(request);
        if (path==='/api/discover') return json(await actions.discover(parsedUrl(input.source,'public clone URL').href,request.signal));
        if (path==='/api/check') {
          await actions.available(projectPath(input.project));
          return json({available:true});
        }
        if (path==='/api/defaults') {
          const {mode,tags,visibility}=settings(input,true);
          const namespace=field(input.namespace,'namespace',500);
          validateProjectPath(namespace+'/project');
          if (typeof input.auto!=='boolean') throw new RequestError('Choose an auto-fill preference.');
          await actions.allowed(namespace+'/project',visibility);
          state.saveDefaults({namespace,mode,visibility,tags,auto:input.auto});
          return json(state.defaults());
        }
      }
    } catch(error) { throw editorError(error); }
  }
  const single = path.match(/^\/api\/cache\/(\d+)\/clear$/);
  if (method === 'POST' && single) {
    const mirror = state.mirror(Number(single[1]));
    const base = state.publicDestination()?.url;
    if (!mirror || !base) throw new RequestError('Unknown mirror.', 404);
    if (busy.size) throw new RequestError('Wait for queued syncs to finish before clearing the cache.', 409);
    const key = cacheKey(base, mirror.project);
    if (cache) await serialized(() => cache.clearOne(key));
    else {
      const bytes = inventory.get(key)?.bytes || 0;
      inventory.delete(key);
      if (bytes) state.storage.record(totalBytes(), -bytes, 'Cleared', mirror);
    }
    return json({ok:true});
  }
  if (method === 'POST' && path === '/api/cache/clear') {
    if (!cache) throw new RequestError('Cache unavailable in demo mode.', 403);
    if (busy.size) throw new RequestError('Wait for queued syncs to finish before clearing the cache.', 409);
    await serialized(() => cache.clearRepositories());
    return json({ ok: true });
  }
  if (method === 'GET') {
    if (path === '/api/storage') {
      const disk = cache ? await statfs(cache.root) : null;
      const now = Date.now();
      const base = state.publicDestination()?.url;
      const { latest, ...history } = state.storage.report(now);
      const strategies = new Map(latest.map(t => [t.id, t.strategy]));
      const changes = state.storage.changes();
      const items = state.mirrors().map(m => {
        const entry = base && inventory.get(cacheKey(base, m.project));
        return { id: m.id, bytes: entry ? entry.bytes : 0, changed: changes.get(m.id), strategy: strategies.get(m.id) };
      });
      return json({ ...history, items, now, ...cacheSummary(), free: disk ? disk.bavail * disk.bsize : 184e9,
        age: cache ? cache.policy.age : 30 * 86400000,
        workers: workerCount(), mode: rebuildMode() });
    }
    if (path === '/api/state') {
      const now = Date.now();
      return json({ demo, automation:{...state.schedule.policy(),workers:workerCount()}, admin: Boolean(admin), destination: state.publicDestination(), defaults:state.defaults(), mirrors: state.dashboard(now), cache: cacheSummary(), now });
    }
    if (path === '/api/runs') {
      const id = searchParams.has('mirror') ? Number(searchParams.get('mirror')) : null;
      const offset = Number(searchParams.get('offset') ?? 0);
      if ((id !== null && (!Number.isSafeInteger(id) || id < 1)) || !Number.isSafeInteger(offset) || offset < 0) {
        throw new RequestError('Invalid run history filter.');
      }
      const runs = state.runs(id, offset);
      return json({ runs: runs.slice(0, 100), more: runs.length > 100 });
    }
  }

  if (method === 'POST' && (path === '/api/destination' || path === '/api/destination/test')) {
    if (demo) throw new RequestError('The demo destination is read-only.', 403);
    const input = await body(request);
    const target = parsedUrl(input.url, 'GitLab instance URL');
    const url = target.href.replace(/\/+$/, '');
    if (!allowDestination(target, process.env.ECHO_HTTP_GITLAB)) {
      throw new RequestError('Use HTTPS for the GitLab instance URL.');
    }
    const saved = state.publicDestination();
    const changed = saved && saved.url !== url;
    if (path === '/api/destination' && changed && state.mirrors().length) {
      throw new RequestError('This GitLab instance has mirror mappings. Remove the mappings before switching instances.', 409);
    }
    const token = input.token === undefined || input.token === ''
      ? (!changed ? state.destination()?.token : undefined)
      : field(input.token, 'personal access token', 512);
    if (!token) throw new RequestError('Enter a GitLab personal access token.');
    const gitlab = new GitLab({ url, token });
    let account: string;
    try { account = await gitlab.account(); }
    catch (error) {
      const message = error instanceof Error ? error.message.replaceAll(token, '***') : 'Connection failed.';
      throw new RequestError(`Could not connect to GitLab. ${message}`, 422);
    }
    if (path === '/api/destination') {
      const current = state.publicDestination();
      if (current && current.url !== url && state.mirrors().length) {
        throw new RequestError('This GitLab instance has mirror mappings. Remove the mappings before switching instances.', 409);
      }
      state.saveDestination({ url, token, account });
      probeVersion++;
      state.status.gitlab(null);
    }
    return json({ url, account });
  }

  if (method === 'POST' && path === '/api/mirrors') {
    const input = await body(request);
    const target = destination();
    const source = parsedUrl(input.source, 'public clone URL').href;
    const project = projectPath(input.project);
    let draft;
    if (input.settings!==undefined) {
      try { draft=await editor(state,target,demo).prepare(input,source,project,request.signal); }
      catch(error) { throw editorError(error); }
      projectPath(project);
      if (destination().url!==target.url) throw new RequestError('Destination changed.',409);
    }
    const id = state.addMirror({ source, project, settings:draft?.next },draft?.managed);
    enqueue(state.mirror(id)!, target);
    return json({ id }, 202);
  }

  if (method === 'POST' && path === '/api/sync') {
    const target = destination();
    const ids = state.mirrors().map((mirror) => enqueue(mirror, target)).filter((id) => id !== null);
    return json({ ids }, 202);
  }

  const match = path.match(/^\/api\/mirrors\/(\d+)(\/sync)?$/);
  if (match) {
    const id = Number(match[1]);
    const mirror = state.mirror(id);
    if (!mirror) throw new RequestError('Mirror not found.', 404);
    if (method === 'POST' && match[2]) {
      const run = enqueue(mirror, destination());
      if (!run) throw new RequestError('This mirror already has a sync queued or running.', 409);
      return json({ id: run }, 202);
    }
    if (!match[2] && (method === 'DELETE' || method === 'PATCH')) {
      const input = method === 'PATCH' ? await body(request) : null;
      if (!state.mirror(id)) throw new RequestError('Mirror not found.', 404);
      if (busy.has(id)) throw new RequestError('Wait for the current sync to finish first.', 409);
      if (input && input.settings!==undefined) {
        const target=destination();
        const project=projectPath(input.project,id);
        let draft;
        try { draft=await editor(state,target,demo).prepare(input,mirror.source,project,request.signal,id); }
        catch(error) { throw editorError(error); }
        if (busy.has(id) || !state.mirror(id)) throw new RequestError('Mirror unavailable. Refresh and retry.',409);
        state.configure(id,projectPath(project,id),draft.next,draft.managed,draft.visibility);
        cleanupPending=true;
        enqueue(state.mirror(id)!,target);
        return json({id},202);
      }
      if (input) state.editMirror(id, projectPath(input.project, id));
      else state.removeMirror(id);
      if (busy.size) cleanupPending = true;
      else await cleanup();
      return json({ id });
    }
  }
  throw new RequestError('Not found.', 404);
}

const server = Bun.serve({
  hostname, port, idleTimeout: 120, maxRequestBodySize: 2_097_152,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') return json({ ok: true });
    const status = authorize(request);
    if (status !== 200) return json({ error: 'Use the configured ECHO origin.' }, status);
    const asset = assets.get(url.pathname);
    if (asset && request.method === 'GET') return new Response(asset, { headers });
    try { return await api(request, url); }
    catch (error) {
      if (error instanceof RequestError || error instanceof AdminError) return json({ error: error.message }, error.status);
      console.error('Local mirror server request failed:', error instanceof Error ? error.name : 'unknown error');
      return json({ error: 'The local server could not complete this request.' }, 500);
    }
  },
});
state.interruptRuns();
monitor();
setInterval(monitor, 60_000).unref();
dispatchDue();
setInterval(dispatchDue, 5000).unref();
console.log(`ECHO is listening at ${server.url.origin}`);
