import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { runGit } from '../src/git';

const root = await mkdtemp(join(tmpdir(), 'mirror-test-'));
const token = 'fixture-token';
const source = join(root, 'source.git');
const checkout = join(root, 'checkout');
const target = join(root, 'mirrors/tool.git');
const secondTarget = join(root, 'mirrors/second.git');
const cli = resolve(import.meta.dir, '../cli.ts');
const basic = `Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`;
let project: Record<string, any> | undefined;
let secondProject: Record<string, any> | undefined;
let port: number;
let creationCount = 0;

async function serveGit(req: Request, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/mirrors/') && req.headers.get('authorization') !== basic) {
    return new Response('Authenticate', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="fixture"' } });
  }
  if (!url.pathname.startsWith('/mirrors/')) {
    assert.equal(req.headers.get('authorization'), null, 'Public sources must receive no destination credentials');
  }
  const bytes = await req.arrayBuffer();
  const backend = Bun.spawn(['git', 'http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname.replace(/^\/alternate\//, '/'),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers.get('content-type') ?? '',
      CONTENT_LENGTH: String(bytes.byteLength),
      HTTP_GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
      REMOTE_USER: url.pathname.startsWith('/mirrors/') ? 'oauth2' : '',
    },
    stdin: new Blob([bytes]), stdout: 'pipe', stderr: 'pipe',
  });
  const [payload, stderr, code] = await Promise.all([
    new Response(backend.stdout).arrayBuffer(), new Response(backend.stderr).text(), backend.exited,
  ]);
  assert.equal(code, 0, stderr);
  const buffer = Buffer.from(payload);
  const end = buffer.indexOf('\r\n\r\n');
  const headers = new Headers();
  let status = 200;
  for (const line of buffer.subarray(0, end).toString().split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    if (line.slice(0, separator).toLowerCase() === 'status') status = parseInt(line.slice(separator + 1), 10);
    else headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return new Response(buffer.subarray(end + 4), { status, headers });
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith('/api/v4/')) return serveGit(req, url);
  assert.equal(req.headers.get('private-token'), token);
  switch (`${req.method} ${decodeURIComponent(url.pathname)}`) {
    case 'GET /api/v4/user': return Response.json({ username: 'mirror-user' });
    case 'GET /api/v4/groups/mirrors': return Response.json({ id: 7 });
    case 'GET /api/v4/projects/mirrors/tool': return project ? Response.json(project) : new Response(null, { status: 404 });
    case 'GET /api/v4/projects/mirrors/second': return secondProject ? Response.json(secondProject) : new Response(null, { status: 404 });
    case 'POST /api/v4/projects': {
      const body = await req.json();
      assert.equal(body.namespace_id, 7);
      assert.equal(body.visibility, 'private');
      assert.equal(body.initialize_with_readme, false);
      const repo = body.path === 'second' ? secondTarget : target;
      await runGit(['init', '--bare', '--initial-branch=main', repo]);
      await runGit(['-C', repo, 'config', 'http.receivepack', 'true']);
      await runGit(['-C', repo, 'config', 'receive.denyDeleteCurrent', 'refuse']);
      creationCount++;
      if (body.path === 'second') {
        return Response.json(secondProject = { id: 12, path_with_namespace: 'mirrors/second', description: body.description, archived: false });
      }
      return Response.json(project = { id: 11, path_with_namespace: 'mirrors/tool', description: body.description, archived: false });
    }
    case 'PUT /api/v4/projects/12': {
      const body = await req.json();
      await runGit(['-C', secondTarget, 'symbolic-ref', 'HEAD', `refs/heads/${body.default_branch}`]);
      return Response.json(secondProject = { ...secondProject, ...body });
    }
    case 'PUT /api/v4/projects/11': {
      const body = await req.json();
      await runGit(['-C', target, 'rev-parse', `refs/heads/${body.default_branch}`]);
      await runGit(['-C', target, 'symbolic-ref', 'HEAD', `refs/heads/${body.default_branch}`]);
      return Response.json(project = { ...project, ...body });
    }
    default: throw new Error(`Unexpected request ${req.method} ${url.pathname}`);
  }
}

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
port = server.port!;
try {
  const base = `http://127.0.0.1:${port}`;
  const cfg = join(root, 'config.json');
  await writeFile(cfg, JSON.stringify({ gitlabUrl: base, mirrors: [{ source: `${base}/source.git`, project: 'mirrors/tool' }] }));
  const git = (...args: string[]) => runGit(['-C', checkout, ...args]);
  await runGit(['init', '--bare', '--initial-branch=main', source]);
  await runGit(['init', '--initial-branch=main', checkout]);
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'First');
  await git('branch', 'old');
  await git('tag', 'v1');
  await git('push', source, 'main', 'old', 'v1', 'main:refs/pull/7/head');

  async function sync(expectedCode = 0) {
    const proc = Bun.spawn(['bun', 'run', cli, cfg], { env: { ...process.env, GITLAB_TOKEN: token }, stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(code, expectedCode, stdout + stderr);
    assert.ok(!(stdout + stderr).includes(token));
    assert.ok(!(stdout + stderr).includes(basic.slice(6)));
    return expectedCode === 0 ? JSON.parse(stdout) : JSON.parse(stderr);
  }
  const refs = async () => (await runGit(['-C', target, 'for-each-ref', '--format=%(refname)'])).stdout.trim().split('\n');

  const first = await sync();
  assert.equal(first.created, true);
  assert.equal(first.defaultBranch, 'main');
  assert.deepEqual(await refs(), ['refs/heads/main', 'refs/heads/old', 'refs/tags/v1']);
  assert.equal((await sync()).created, false);
  assert.equal(creationCount, 1);

  await git('checkout', '-b', 'next');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'Second');
  await git('tag', '-f', 'v1');
  await git('push', '--force', source, 'next', 'v1');
  await runGit(['-C', source, 'symbolic-ref', 'HEAD', 'refs/heads/next']);
  await git('push', source, ':main', ':old');
  assert.equal((await sync()).defaultBranch, 'next');
  assert.deepEqual(await refs(), ['refs/heads/next', 'refs/tags/v1']);
  assert.equal(
    (await runGit(['-C', source, 'show-ref', '--hash', 'refs/tags/v1'])).stdout,
    (await runGit(['-C', target, 'show-ref', '--hash', 'refs/tags/v1'])).stdout,
  );

  project!.description = 'Unrelated project';
  assert.match((await sync(1)).error, /already exists/);
  assert.deepEqual(await refs(), ['refs/heads/next', 'refs/tags/v1']);
  assert.ok(!(await readFile(cfg, 'utf8')).includes(token));
  await writeFile(cfg, JSON.stringify({ gitlabUrl: base, mirrors: [
    { source: `${base}/source.git`, project: 'mirrors/tool' },
    { source: `${base}/alternate/source.git`, project: 'mirrors/second' },
  ] }));
  const batch = Bun.spawn(['bun', 'run', cli, cfg], { env: { ...process.env, GITLAB_TOKEN: token }, stderr: 'pipe' });
  const [out, err, exitCode] = await Promise.all([new Response(batch.stdout).text(), new Response(batch.stderr).text(), batch.exited]);
  assert.equal(exitCode, 1, out + err);
  assert.equal(JSON.parse(err).project, 'mirrors/tool');
  assert.equal(JSON.parse(out).project, 'mirrors/second');
  assert.equal((await runGit(['-C', secondTarget, 'symbolic-ref', 'HEAD'])).stdout.trim(), 'refs/heads/next');
  console.log('Passed project creation, repeat sync, ref filtering, default-branch replacement, branch deletion, forced tag update, and existing-project guard.');
  console.log('Passed multi-source run against one instance with failure isolation.');

  // A fresh web data directory and a simulated GitLab API backed by real Git.
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const webPort = probe.port!;
  probe.stop(true);
  const webUrl = `http://127.0.0.1:${webPort}`;
  const webData = join(root, 'web-data');
  const appDir = resolve(import.meta.dir, '..');
  const web = Bun.spawn(['bun', 'run', 'server.ts'], {
    cwd: appDir,
    env: { ...process.env, MIRROR_PORT: String(webPort), MIRROR_DATA_DIR: webData },
    stdout: 'inherit', stderr: 'inherit',
  });

  let cookie = '';
  async function api(path: string, method = 'GET', data?: object, expectedStatus = 200, origin = webUrl) {
    const response = await fetch(`${webUrl}/api${path}`, {
      method,
      headers: { Cookie:cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data),
    });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';')[0];
    const json = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(json));
    assert.ok(!JSON.stringify(json).includes(token));
    return json;
  }

  try {
    for (let check = 0; ; check++) {
      try { assert.equal((await api('/state','GET',undefined,401)).setup,true); break; }
      catch (error) { if (check >= 30) throw error; await Bun.sleep(100); }
    }
    const password = 'first-password';
    const setup = { password, confirm: password };
    await api('/session/setup', 'POST', setup, 403, 'http://untrusted.example');
    await api('/session/setup', 'POST', { ...setup, confirm: 'typo' }, 400);
    await api('/session/setup', 'POST', setup);
    const original = cookie;
    await api('/session/setup', 'POST', setup, 409);
    const change = { current: password, password: 'new-password', confirm: 'new-password' };
    await api('/session/password', 'POST', { ...change, current:'wrong' }, 403);
    await api('/session/password', 'POST', { ...change, confirm:'wrong' }, 400);
    await api('/session/login', 'POST', { password });
    await api('/session/password', 'POST', change);
    const replacement = cookie;
    await api('/state');
    cookie = original;
    await api('/state', 'GET', undefined, 401);
    await api('/session/password', 'POST', change, 401);
    await api('/session/login', 'POST', { password }, 401);
    cookie = replacement;
    await api('/session/logout', 'POST', {});
    cookie = replacement;
    await api('/state', 'GET', undefined, 401);
    await api('/session/login', 'POST', {password: change.password});
    console.log('Passed first setup, current password verification, confirmation, change, logout and session invalidation.');
    assert.equal((await api('/state')).destination, null);
    await api('/destination', 'POST', { url: base, token }, 403, 'http://untrusted.example');
    await api('/destination/test', 'POST', { url: base, token });
    assert.equal((await api('/state')).destination, null);
    assert.equal((await api('/destination', 'POST', { url: base, token })).account, 'mirror-user');
    const db = new Database(join(webData, 'mirror.sqlite3'), { readonly: true });
    assert.notEqual(db.query('SELECT token FROM destination').get().token, token);
    db.close();

    project!.description = `Mirror of ${base}/source.git`;
    const mirror = await api('/mirrors', 'POST', { source: `${base}/source.git`, project: 'mirrors/tool' }, 202);
    await api('/mirrors', 'POST', { source: `${base}/source.git`, project: 'MIRRORS/TOOL' }, 409);
    async function finished(status: string) {
      for (let check = 0; ; check++) {
        const { runs } = await api(`/runs?mirror=${mirror.id}`);
        if (runs[0]?.status === status) return runs[0];
        if (check >= 60) throw new Error(`Expected ${status}: ${JSON.stringify(runs)}`);
        await Bun.sleep(50);
      }
    }
    assert.equal((await finished('synced')).stage, 'Push branches and tags');
    assert.equal((await api('/state')).mirrors[0].status, 'synced');

    project!.description = 'Unrelated project';
    await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 202);
    const failure = await finished('failed');
    assert.equal(failure.stage, 'Find GitLab project');
    assert.match(failure.error, /already exists/);
    await api(`/mirrors/${mirror.id}`, 'PATCH', { project: 'mirrors/other' });
    assert.equal((await api('/state')).mirrors[0].status, null);
    await api(`/mirrors/${mirror.id}`, 'DELETE');
    assert.equal((await api('/state')).mirrors.length, 0);
    assert.equal((await api('/runs')).runs[0].mirror_id, null);
    assert.deepEqual(await refs(), ['refs/heads/next', 'refs/tags/v1']);
    assert.match(await (await fetch(webUrl)).text(), /ECHO/);
    console.log('Passed web destination setup, origin checks, token storage, background Git sync, failure details, mapping edit, and removal with retained history.');

  } finally {
    web.kill();
    await web.exited;
  }
} finally {
  server.stop(true);
  await rm(root, { force: true, recursive: true });
}
