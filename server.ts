import { adminAccess, AdminError } from './src/admin';
import { accessPolicy, allowDestination } from './src/access';
import { demoState, simulateSync } from './src/demo';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitLab, httpUrl, validateProjectPath, type GitLabDestination } from './src/gitlab';
import { syncMirror } from './src/mirror';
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
const pending: Array<{ id: number; mirror: Mirror; destination: GitLabDestination }> = [];
const busy = new Set<number>();
let working = false;

const assets = new Map([
  ['/', Bun.file(join(import.meta.dir, 'web', 'index.html'))],
  ['/app.js', Bun.file(join(import.meta.dir, 'web', 'app.js'))],
  ['/styles.css', Bun.file(join(import.meta.dir, 'web', 'styles.css'))],
  ['/deck.png', Bun.file(join(import.meta.dir, 'web', 'deck.png'))],
]);

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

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

function enqueue(mirror: Mirror, target: GitLabDestination) {
  if (busy.has(mirror.id)) return null;
  const id = state.queue(mirror);
  pending.push({ id, mirror, destination: target });
  busy.add(mirror.id);
  return id;
}

async function drain() {
  if (working) return;
  working = true;
  try {
    for (let job = pending.shift(); job; job = pending.shift()) {
      const { id, mirror, destination: target } = job;
      try {
        state.stage(id, null);
        const onStage = (stage: string) => state.stage(id, stage);
        const result = demo ? await simulateSync(onStage)
          : await syncMirror(target, mirror, join(dataDir, 'clones'), onStage);
        state.finish(id, { projectUrl: result.projectUrl, output: result.pushOutput.slice(0, 8000) });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The sync failed.';
        state.finish(id, { error: message.replaceAll(target.token, '***').slice(0, 2000) });
      } finally {
        busy.delete(mirror.id);
      }
    }
  } finally {
    working = false;
  }
}

async function api(request: Request, url: URL) {
  const { pathname: path, searchParams } = url;
  const { method } = request;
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
  if (method === 'GET') {
    if (path === '/api/state') {
      const now = Date.now();
      return json({ demo, admin: Boolean(admin), destination: state.publicDestination(), mirrors: state.dashboard(now), now });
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
    }
    return json({ url, account });
  }

  if (method === 'POST' && path === '/api/mirrors') {
    const input = await body(request);
    const target = destination();
    const source = parsedUrl(input.source, 'public clone URL').href;
    const project = projectPath(input.project);
    const id = state.addMirror({ source, project });
    enqueue({ id, source, project }, target);
    void drain();
    return json({ id }, 202);
  }

  if (method === 'POST' && path === '/api/sync') {
    const target = destination();
    const ids = state.mirrors().map((mirror) => enqueue(mirror, target)).filter((id) => id !== null);
    void drain();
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
      void drain();
      return json({ id: run }, 202);
    }
    if (!match[2] && (method === 'DELETE' || method === 'PATCH')) {
      const input = method === 'PATCH' ? await body(request) : null;
      if (!state.mirror(id)) throw new RequestError('Mirror not found.', 404);
      if (busy.has(id)) throw new RequestError('Wait for the current sync to finish first.', 409);
      if (input) state.editMirror(id, projectPath(input.project, id));
      else state.removeMirror(id);
      return json({ id });
    }
  }
  throw new RequestError('Not found.', 404);
}

const server = Bun.serve({
  hostname, port, maxRequestBodySize: 16_384,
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
console.log(`ECHO is listening at ${server.url.origin}`);
