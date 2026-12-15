import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
const selectiveTarget = join(root, 'mirrors/scoped.git');
let scopedProject: Record<string, any> | undefined;
let secondProject: Record<string, any> | undefined;
let port: number;
let creationCount = 0;
let fetches = 0, pushes = 0;
let outage = '';
let failSeed = false, seedRequests = 0;
let sourceBytes = 0, seedBytes = 0, delayMbps = 0;
let pauseSource: Promise<void> | undefined;

async function serveGit(req: Request, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/mirrors/') && req.headers.get('authorization') !== basic) {
    return new Response('Authenticate', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="fixture"' } });
  }
  if (!url.pathname.startsWith('/mirrors/')) {
    assert.equal(req.headers.get('authorization'), null, 'Public sources must receive no destination credentials');
  }
  if (url.pathname.startsWith('/source.git/')) await pauseSource;
  const bytes = await req.arrayBuffer();
  if (url.pathname.endsWith('/git-receive-pack')) pushes++;
  const transfer = url.pathname.endsWith('/git-upload-pack') && /command=fetch|want [0-9a-f]+/.test(Buffer.from(bytes).toString());
  const fromGitLab = url.pathname.startsWith('/mirrors/');
  if (transfer) {
    fetches++;
    if (fromGitLab) {
      seedRequests++;
      if (failSeed) return new Response('Seed unavailable', {status:503});
    }
  }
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
  if (transfer) {
    const count = buffer.length - end - 4;
    if (fromGitLab) seedBytes += count;
    else {
      sourceBytes += count;
      if (delayMbps) await Bun.sleep(count * 8 / (delayMbps * 1000));
    }
  }
  return new Response(buffer.subarray(end + 4), { status, headers });
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (outage && url.pathname.startsWith(outage)) return new Response('Unavailable',{status:503});
  if (process.env.ECHO_SCALE === '1') {
    const alias = decodeURIComponent(url.pathname).match(/^\/api\/v4\/projects\/mirrors\/bench(\d+)$/);
    if (alias && req.method === 'GET' && req.headers.get('private-token') === token)
      return Response.json({...project, path_with_namespace: 'mirrors/bench' + alias[1]});
    url.pathname = url.pathname.replace(/^\/mirrors\/bench\d+\.git\//, '/mirrors/tool.git/');
  }
  if (!url.pathname.startsWith('/api/v4/')) return serveGit(req, url);
  assert.equal(req.headers.get('private-token'), token);
  switch (`${req.method} ${decodeURIComponent(url.pathname)}`) {
    case 'GET /api/v4/user': return Response.json({ username: 'mirror-user' });
    case 'GET /api/v4/groups': return Response.json([{full_path:'mirrors',visibility:'internal'}]);
    case 'GET /api/v4/groups/mirrors': return Response.json({ id: 7, visibility:'internal' });
    case 'GET /api/v4/projects/mirrors/tool': return project ? Response.json(project) : new Response(null, { status: 404 });
    case 'GET /api/v4/projects/mirrors/scoped': return scopedProject ? Response.json(scopedProject) : new Response(null, {status:404});
    case 'PUT /api/v4/projects/13': {
      const body=await req.json();
      if (body.default_branch) await runGit(['-C',selectiveTarget,'symbolic-ref','HEAD','refs/heads/'+body.default_branch]);
      return Response.json(scopedProject={...scopedProject,...body});
    }
    case 'GET /api/v4/projects/mirrors/second': return secondProject ? Response.json(secondProject) : new Response(null, { status: 404 });
    case 'POST /api/v4/projects': {
      const body = await req.json();
      assert.equal(body.namespace_id, 7);
      assert.equal(body.visibility, body.path==='scoped'?'internal':'private');
      assert.equal(body.initialize_with_readme, false);
      const repo = body.path==='scoped'?selectiveTarget:body.path === 'second' ? secondTarget : target;
      await runGit(['init', '--bare', '--initial-branch=main', repo]);
      await runGit(['-C', repo, 'config', 'http.receivepack', 'true']);
      await runGit(['-C', repo, 'config', 'receive.denyDeleteCurrent', 'refuse']);
      creationCount++;
      if (body.path==='scoped') return Response.json(scopedProject={
        id:13, path_with_namespace:'mirrors/scoped', description:body.description, visibility:body.visibility, archived:false,
      });
      if (body.path === 'second') {
        return Response.json(secondProject = { id: 12, path_with_namespace: 'mirrors/second', description: body.description, archived: false });
      }
      return Response.json(project = { id: 11, visibility:body.visibility, path_with_namespace: 'mirrors/tool', description: body.description, archived: false });
    }
    case 'PUT /api/v4/projects/12': {
      const body = await req.json();
      await runGit(['-C', secondTarget, 'symbolic-ref', 'HEAD', `refs/heads/${body.default_branch}`]);
      return Response.json(secondProject = { ...secondProject, ...body });
    }
    case 'PUT /api/v4/projects/11': {
      const body = await req.json();
      if (body.visibility) return Response.json(project={...project,...body});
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
  const env = { ...process.env, ECHO_SYNC_WORKERS: '2', ECHO_CACHE_REBUILD: 'gitlab', ECHO_CACHE_DIR: '', ECHO_CACHE_SIZE: '20GB', ECHO_CACHE_MAX_AGE: '30d', ECHO_ORIGIN: '', MIRROR_HOST: '127.0.0.1' };
  const cfg = join(root, 'config.json');
  await writeFile(cfg, JSON.stringify({ gitlabUrl: base, mirrors: [{ source: `${base}/source.git`, project: 'mirrors/tool' }] }));
  const git = (...args: string[]) => runGit(['-C', checkout, ...args]);
  await runGit(['init', '--bare', '--initial-branch=main', source]);
  await runGit(['init', '--initial-branch=main', checkout]);
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'First');
  await git('branch', 'old');
  await git('tag', 'v1');
  await git('push', source, 'main', 'old', 'v1', 'main:refs/pull/7/head');

  async function sync(expectedCode = 0, size = '20GB', mode = 'gitlab') {
    const proc = Bun.spawn(['bun', 'run', cli, cfg], { env: { ...env, GITLAB_TOKEN: token, ECHO_CACHE_SIZE: size, ECHO_CACHE_REBUILD: mode }, stderr: 'pipe' });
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
  assert.equal(first.outcome, 'initial');
  assert.ok(fetches > 0 && pushes > 0);
  const before = [fetches, pushes];
  if (process.env.ECHO_SCALE === '1') {
    const scale = join(root,'scale.json');
    for (const count of [10,100,500,1000]) {
      const mirrors = Array.from({length:count}, (_,n)=>({source:base+'/source.git', project:'mirrors/bench'+n}));
      await writeFile(scale,JSON.stringify({gitlabUrl:base,mirrors}));
      for (const workers of [1,3]) {
        const start = performance.now();
        const batch = Bun.spawn(['bun','run',cli,scale], {env:{...env,GITLAB_TOKEN:token,ECHO_SYNC_WORKERS:String(workers)},stderr:'pipe'});
        const [out,err,code] = await Promise.all([new Response(batch.stdout).text(),new Response(batch.stderr).text(),batch.exited]);
        assert.equal(code,0,err);
        assert.equal(out.trim().split('\n').filter(line=>JSON.parse(line).outcome==='unchanged').length,count);
        assert.deepEqual([fetches,pushes],before);
        const usage = batch.resourceUsage()!;
        console.log(JSON.stringify({count,workers,ms:Math.round(performance.now()-start),rss:usage.maxRSS,cpu:usage.cpuTime},(_,v)=>typeof v==='bigint'?Number(v):v));
      }
    }
  }
  assert.equal((await sync()).outcome, 'unchanged');
  await runGit(['-C', source, 'symbolic-ref', 'HEAD', 'refs/heads/old']);
  assert.equal((await sync()).defaultBranch, 'old');
  assert.equal(project!.default_branch, 'old');
  await runGit(['-C', source, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  assert.equal((await sync()).defaultBranch, 'main');
  assert.deepEqual([fetches, pushes], before, 'No pack transfers for equal refs or default-only changes');
  console.log('Passed no-transfer checks and default-only changes.');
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

  // Rewrite the default branch without moving the tag. Restore it after verifying the forced update.
  await git('push', '--force', source, 'HEAD~1:refs/heads/next');
  assert.equal((await sync()).outcome, 'updated');
  assert.equal((await runGit(['-C', target, 'rev-parse', 'next'])).stdout, (await git('rev-parse','HEAD~1')).stdout);
  await git('push', source, 'next');
  assert.equal((await sync()).outcome, 'updated');
  const cliCache = join(root, 'data', 'echo-v1');
  const cached = async (dir: string) => (await readdir(dir)).filter(name => name.endsWith('.git'));
  assert.equal((await cached(cliCache)).length, 1);
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.com','tag','-a','release','-m','Release');
  await git('push',source,'release');
  assert.equal((await sync(0, '0')).strategy, 'gitlab');
  assert.equal(seedRequests,1);
  assert.deepEqual(await cached(cliCache), []);
  const unchanged = [fetches,pushes];
  assert.equal((await sync()).outcome, 'unchanged');
  assert.deepEqual([fetches,pushes], unchanged);
  assert.deepEqual(await cached(cliCache), []);
  await git('push',source,':release');
  await runGit(['-C',target,'branch','destination-only']);
  assert.equal((await sync()).strategy, 'upstream');
  assert.equal(seedRequests,1,'Never seed a diverged destination');
  assert.deepEqual(await refs(), ['refs/heads/next','refs/tags/v1']);
  async function advance(message: string) {
    await git('-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','--allow-empty','-m',message);
    await git('push',source,'next');
  }
  await advance('Increment');
  assert.equal((await sync()).strategy,'incremental');
  const path = join(cliCache,(await cached(cliCache))[0]);
  await rm(join(path,'objects'), {recursive:true});
  await advance('Recover');
  assert.equal((await sync()).strategy,'gitlab');
  failSeed = true;
  await advance('Failed seed');
  assert.equal((await sync(0,'0')).strategy,'upstream');
  assert.equal(seedRequests,3);
  failSeed = false;
  assert.equal((await runGit(['-C',target,'rev-parse','next'])).stdout,(await git('rev-parse','next')).stdout);
  console.log('Passed verified seed, warm fetch, divergence, damaged workspace and failed seed fallback.');
  for (outage of ['/api/v4/projects/', '/source.git/']) {
    const priorPushes = pushes;
    assert.match((await sync(1)).error,/503/);
    assert.equal(pushes,priorPushes);
  }
  outage = '';
  assert.equal((await sync()).outcome,'unchanged');
  console.log('Passed upstream and GitLab outage recovery.');
  if (process.env.ECHO_BENCHMARK === '1') {
    await writeFile(join(checkout,'payload'), randomBytes(8 * 1024 * 1024));
    await git('add','payload');
    await advance('Benchmark fixture');
    await sync(0,'0','upstream');
    for (const rate of [0, 50]) {
      delayMbps = rate;
      for (let trial = 1; trial <= 3; trial++) {
        for (const mode of ['upstream','gitlab']) {
          await advance('Trial ' + trial + mode);
          sourceBytes = seedBytes = 0;
          const start = performance.now();
          const result = await sync(0,'0',mode);
          const ms = Math.round(performance.now() - start);
          assert.equal(result.strategy,mode);
          console.log(JSON.stringify({rate,trial,mode,sourceBytes,seedBytes,ms}));
        }
      }
    }
    delayMbps = 0;
  }
  if (process.env.ECHO_LARGE === '1') {
    await writeFile(join(checkout,'large'), randomBytes(64 * 1024 * 1024));
    await git('add','large');
    await advance('64 MiB fixture');
    const start = performance.now();
    const large = await sync(0,'10MB','upstream');
    assert.equal(large.outcome,'updated');
    assert.deepEqual(await cached(cliCache),[]);
    console.log('Oversized sync',Math.round(performance.now()-start),'ms',large.transfer);
  }
  console.log('Passed annotated tags, tag deletion, destination drift and zero retention.');
  project!.description = 'Unrelated project';
  assert.match((await sync(1)).error, /already exists/);
  assert.deepEqual(await refs(), ['refs/heads/next', 'refs/tags/v1']);
  assert.ok(!(await readFile(cfg, 'utf8')).includes(token));
  await writeFile(cfg, JSON.stringify({ gitlabUrl: base, mirrors: [
    { source: `${base}/source.git`, project: 'mirrors/tool' },
    { source: `${base}/alternate/source.git`, project: 'mirrors/second' },
  ] }));
  const batch = Bun.spawn(['bun', 'run', cli, cfg], { env: { ...env, GITLAB_TOKEN: token }, stderr: 'pipe' });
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
  // Open a database with the original schema and preserve pre-upgrade history.
  await Bun.write(join(webData, 'clones', 'README'), 'unrelated');
  const old = new Database(join(webData, 'mirror.sqlite3'));
  old.exec(`CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER REFERENCES mirrors(id) ON DELETE SET NULL,
    source TEXT NOT NULL, project TEXT NOT NULL, status TEXT NOT NULL, stage TEXT,
    started_at TEXT NOT NULL, finished_at TEXT, error TEXT, output TEXT, project_url TEXT
  );
  INSERT INTO runs(source, project, status, started_at) VALUES ('legacy','old/project','synced','2020-01-01')`);
  old.close();
  const appDir = resolve(import.meta.dir, '..');
  const startWeb = () => Bun.spawn(['bun', 'run', 'server.ts'], {
    cwd: appDir,
    env: { ...env, MIRROR_PORT: String(webPort), MIRROR_DATA_DIR: webData },
    stdout: 'inherit', stderr: 'inherit',
  });

  let web = startWeb();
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

  async function waitForWeb() {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (web.exitCode !== null || web.signalCode !== null) {
        throw new Error(`Web server exited during startup: ${web.exitCode ?? web.signalCode}`);
      }
      const response = await fetch(`${webUrl}/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.ok && (await response.json()).ok) return;
      await Bun.sleep(100);
    }
    throw new Error(`Web server at ${webUrl} was not ready within 30 seconds`);
  }

  try {
    await waitForWeb();
    assert.equal((await api('/state','GET',undefined,401)).setup,true);
    await api('/storage','GET',undefined,401);
    await api('/schedule','POST',{},401);
    await api('/cache/1/clear','POST',{},401);
    await api('/cache/clear','POST',{},401);
    const password = 'first-password';
    const setup = { password, confirm: password };
    await api('/session/setup', 'POST', setup, 403, 'http://untrusted.example');
    await api('/session/setup', 'POST', { ...setup, confirm: 'typo' }, 400);
    await api('/session/setup', 'POST', setup);
    const legacy = (await api('/runs')).runs[0];
    assert.equal(legacy.project,'old/project');
    assert.equal(legacy.steps,null);
    assert.equal(await readFile(join(webData,'clones','README'),'utf8'),'unrelated');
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
    const snapshot = await fetch(webUrl+'/api/v1/status', {headers:{Origin:'https://dashboard.example'}});
    assert.equal(snapshot.headers.get('access-control-allow-origin'), '*');
    for (const path of ['/state','/storage','/runs']) {
      const restricted = await fetch(webUrl+'/api'+path);
      assert.equal(restricted.status,401);
      assert.equal(restricted.headers.get('access-control-allow-origin'),null);
    }
    assert.equal((await fetch(webUrl+'/api/sync',{method:'POST',headers:{Origin:webUrl}})).status,401);
    assert.equal(snapshot.status,200);
    const value = await snapshot.json();
    assert.equal(value.version,'1.0');
    assert.equal(value.status,'disabled');
    assert.ok(!JSON.stringify(value).includes(token));
    assert.ok(!JSON.stringify(value).includes(base));
    assert.equal(value.gitlab_connected,true);
    assert.ok(value.storage.total_bytes > 0);
    console.log('Passed anonymous status polling and admin access isolation.');
    const db = new Database(join(webData, 'mirror.sqlite3'), { readonly: true });
    assert.notEqual(db.query('SELECT token FROM destination').get().token, token);
    db.close();

    project!.description = `Mirror of ${base}/source.git`;
    let releaseSource!: () => void;
    pauseSource = new Promise<void>(resolve => { releaseSource = resolve; });
    const mirror = await api('/mirrors', 'POST', { source: `${base}/source.git`, project: 'mirrors/tool' }, 202);
    try {
      await api('/cache/clear','POST',{},409);
      await api(`/cache/${mirror.id}/clear`,'POST',{},409);
      await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 409);
      const other = await api('/mirrors', 'POST', { source: `${base}/alternate/source.git`, project:'mirrors/second' },202);
      for (let attempt = 0; ; attempt++) {
        const {mirrors} = await api('/state');
        if (mirrors.find((m:any)=>m.id===other.id).status === 'synced') break;
        if (attempt >= 300) throw new Error('Second worker stalled');
        await Bun.sleep(50);
      }
      await api(`/mirrors/${other.id}`,'DELETE');
      console.log('Passed concurrent web jobs and duplicate rejection.');
    }
    finally { releaseSource(); }
    await api('/mirrors', 'POST', { source: `${base}/source.git`, project: 'MIRRORS/TOOL' }, 409);
    async function finished(status: string) {
      for (let check = 0; ; check++) {
        const { runs } = await api(`/runs?mirror=${mirror.id}`);
        if (runs[0]?.status === status) return runs[0];
        if (check >= 300) throw new Error(`Expected ${status}: ${JSON.stringify(runs)}`);
        await Bun.sleep(50);
      }
    }
    assert.equal((await finished('synced')).output, 'Already up to date.');
    assert.equal((await api('/state')).mirrors[0].status, 'synced');

    const webCache = webData + '-cache/echo-v1';
    assert.deepEqual(await cached(webCache), []);
    async function triggerUpdate() {
      await runGit(['-C',target,'tag','extra']);
      await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 202);
      const run = await finished('synced');
      assert.match(run.output,/Changes synchronized/);
      assert.match(run.steps,/Fetch source/);
      assert.equal((await cached(webCache)).length,1);
    }
    await triggerUpdate();
    await api('/cache/clear','POST',{},403,'http://untrusted.example');
    await api('/cache/clear','POST',{});
    assert.deepEqual(await cached(webCache), []);
    assert.equal((await api('/state')).mirrors.length,1);
    await triggerUpdate();
    const index = new Database(join(webCache, 'index.sqlite'), { readonly: true });
    const activity = () => index.query('SELECT changed, heat FROM entries').get();
    const prior = activity();
    await triggerUpdate();
    assert.deepEqual(activity(), prior, 'Destination drift alone cannot refresh cache age or frequency');
    index.close();
    project!.description = 'Unrelated project';
    await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 202);
    const failure = await finished('failed');
    assert.equal(failure.stage, 'Find GitLab project');
    assert.match(failure.error, /already exists/);
    await api(`/mirrors/${mirror.id}`, 'PATCH', { project: 'mirrors/other' });
    assert.deepEqual(await cached(webCache), []);
    assert.equal((await api('/state')).mirrors[0].status, null);
    project!.description = `Mirror of ${base}/source.git`;
    await api(`/mirrors/${mirror.id}`, 'PATCH', {project:'mirrors/tool'});
    await triggerUpdate();
    const another = await api('/mirrors', 'POST', {source:`${base}/alternate/source.git`,project:'mirrors/second'},202);
    async function waitAll() {
      for (let attempt = 0; attempt < 350; attempt++) {
        const {mirrors} = await api('/state');
        if (mirrors.every((m:any) => m.status === 'synced')) return;
        await Bun.sleep(50);
      }
      throw new Error('Sync all failed to complete');
    }
    await waitAll();
    await api('/cache/clear','POST',{});
    await advance('Sync all from two verified GitLab projects');
    const seedsBefore = seedRequests;
    assert.equal((await api('/sync','POST',{},202)).ids.length,2);
    await waitAll();
    assert.equal(seedRequests,seedsBefore + 2);
    assert.equal((await cached(webCache)).length,2);
    for (const repo of [target,secondTarget]) {
      assert.equal((await runGit(['-C',repo,'rev-parse','next'])).stdout,(await git('rev-parse','next')).stdout);
    }
    const storage = await api('/storage');
    assert.equal(storage.items.length,2);
    assert.ok(storage.used > 0 && storage.free > 0);
    assert.equal(storage.used, storage.items.reduce((sum:number,row:any)=>sum+row.bytes,0));
    assert.ok(storage.stats.hits > 0 && storage.stats.attempts > storage.stats.hits);
    assert.ok(storage.items.every((row:any)=>row.strategy==='gitlab' && row.changed));
    assert.equal(storage.workers,2);
    assert.equal(storage.limit,20e9);
    assert.equal(storage.samples.at(-1).total,storage.used);
    await api('/cache/999/clear','POST',{},404);
    await api(`/cache/${another.id}/clear`,'POST',{},403,'http://untrusted.example');
    await api(`/cache/${another.id}/clear`,'POST',{});
    const afterClear = await api('/storage');
    assert.equal(afterClear.used,storage.items.find((m:any)=>m.id===mirror.id).bytes);
    assert.equal(afterClear.events[0].reason,'Cleared');
    assert.equal(afterClear.items.length,2);
    assert.deepEqual((await api('/state')).cache, { used: afterClear.used, limit: afterClear.limit });
    assert.ok((await api(`/runs?mirror=${another.id}`)).runs[0].strategy === 'gitlab');
    await api(`/mirrors/${another.id}`, 'DELETE');
    assert.equal((await cached(webCache)).length,1);
    console.log('Passed Sync all with two verified GitLab rebuilds after manual eviction.');

    // Interrupt a running job and reopen its original database and cache.
    pauseSource = new Promise<void>(resolve => { releaseSource = resolve; });
    await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 202);
    await finished('syncing');
    web.kill('SIGKILL');
    await web.exited;
    releaseSource();
    web = startWeb();
    await waitForWeb();
    assert.equal((await api('/state','GET',undefined,401)).setup,false);
    await api('/session/login','POST',{password:change.password});
    assert.match((await finished('failed')).error,/stopped/);
    const restored = await api('/storage');
    assert.equal(restored.used,afterClear.used);
    assert.deepEqual(restored.stats,afterClear.stats);
    assert.equal(restored.events[0].reason,'Cleared');
    await api(`/mirrors/${mirror.id}/sync`, 'POST', undefined, 202);
    assert.equal((await finished('synced')).strategy,'unchanged');
    console.log('Passed forced restart, cached inventory, historical metrics, token recovery and retry.');

    const automation=(await api('/state')).automation;
    assert.equal(automation.enabled,false);
    const rule={...automation,enabled:true,minutes:37,stagger:false};
    await api('/schedule','POST',rule,403,'http://untrusted.example');
    await api('/schedule','POST',{...rule,minutes:-1},400);
    const enabled=await api('/schedule','POST',rule);
    await api('/schedule','POST',rule,409);
    const manual=await api('/schedule','POST',{mirror:mirror.id,minutes:0,revision:enabled.revision});
    assert.equal((await api('/state')).mirrors[0].schedule.due,null);
    const restoredRule=await api('/schedule','POST',{mirror:mirror.id,minutes:null,revision:manual.revision});
    // Move the disposable database deadline into the past between real server starts.
    async function overdueRestart() {
      web.kill();
      await web.exited;
      const fixture=new Database(join(webData,'mirror.sqlite3'));
      fixture.run('UPDATE schedules SET due=? WHERE mirror=?',[Date.now()-86400000,mirror.id]);
      fixture.close();
      web=startWeb();
      await waitForWeb();
      await api('/session/login','POST',{password:change.password});
    }
    outage='/source.git/';
    await overdueRestart();
    const failedAuto=await finished('failed');
    assert.equal(failedAuto.trigger_kind,'scheduled');
    assert.equal((await api('/state')).mirrors[0].schedule.attempt,1);
    outage='';
    pauseSource=new Promise<void>(resolve=>{releaseSource=resolve});
    await overdueRestart();
    try {
      const retry=await finished('syncing');
      assert.equal(retry.trigger_kind,'retry');
      assert.equal(retry.attempt,1);
      await api('/mirrors/'+mirror.id+'/sync','POST',undefined,409);
    } finally {releaseSource()}
    await finished('synced');
    const recovered=(await api('/state')).mirrors[0].schedule;
    assert.equal(recovered.attempt,0);
    assert.ok(recovered.due>Date.now());
    assert.equal((await api('/runs?mirror='+mirror.id)).runs.filter((r:any)=>r.trigger_kind!=='manual').length,2);
    await api('/schedule','POST',{...restoredRule,enabled:false});
    console.log('Passed schedule persistence, coalesced restart, automatic failure, retry recovery and duplicate rejection.');

    const mapping = '/mirrors/'+mirror.id;
    const config = () => api(mapping+'/config');
    const sourceUrl = base+'/source.git';
    assert.deepEqual(await api('/discover','POST',{source:sourceUrl}),{branches:['next'],branch:'next',tags:1});
    await api('/discover','POST',{source:'https://secret@example.org/repo.git'},400);
    assert.equal((await api('/namespaces'))[1].path,'mirrors');
    const defaults = {namespace:'mirrors',auto:true,mode:'default',tags:false,visibility:'internal'};
    await api('/defaults','POST',{...defaults,visibility:'public'},400);
    await api('/defaults','POST',defaults);
    assert.deepEqual((await api('/state')).defaults,defaults);
    const previous=await config();
    assert.equal(previous.settings.mode,'all');
    assert.equal(previous.visibility,'private');
    const update = async (settings:object, options={}, status=202) => {
      const {revision,visibility}=await config();
      return api(mapping,'PATCH',{settings,revision,previousVisibility:visibility,project:'mirrors/tool',...options},status);
    };
    const narrow={mode:'selected',branches:['next'],tags:false,visibility:'internal'};
    await update(narrow,{},400);
    await update({...narrow,branches:['missing']},{consent:true},400);
    await update(narrow,{consent:true,remove:['refs/tags/v1'],typed:'wrong'},400);
    await update(narrow,{consent:true});
    await finished('synced');
    assert.equal(project!.visibility,'internal');
    assert.ok((await refs()).includes('refs/tags/v1'),'excluded refs kept by default');
    await update(narrow,{revision:previous.revision},409);
    await runGit(['-C',target,'branch','local-only','next']);
    await git('-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','--allow-empty','-m','Unselected');
    await git('push',source,'HEAD:refs/heads/experimental');
    const excluded=(await git('rev-parse','HEAD')).stdout.trim();
    await git('checkout','next~1','--detach');
    await git('-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','--allow-empty','-m','Selected');
    await git('push','--force',source,'HEAD:refs/heads/next');
    await api(mapping+'/sync','POST',undefined,202);
    await finished('synced');
    const local=join(webCache,(await cached(webCache))[0]);
    assert.equal((await runGit(['-C',local,'for-each-ref','--format=%(refname)'])).stdout.trim(),'refs/heads/next');
    await assert.rejects(runGit(['-C',local,'cat-file','-e',excluded]));
    assert.ok(!(await refs()).includes('refs/heads/experimental'));
    const packs=[fetches,pushes];
    await api(mapping+'/sync','POST',undefined,202);
    await finished('synced');
    assert.deepEqual([fetches,pushes],packs);
    await update({mode:'all',tags:true,visibility:'internal'});
    await finished('synced');
    const remove=(await config()).refs.filter((r:string)=>r!=='refs/heads/next');
    assert.equal(remove.length,2);
    await api('/cache/clear','POST',{});
    await update({mode:'default',tags:false},{remove,typed:'mirrors/tool'});
    await finished('synced');
    assert.deepEqual(await refs(),['refs/heads/local-only','refs/heads/next']);
    assert.equal(project!.visibility,'private');
    await runGit(['-C',target,'branch','-D','local-only']);
    await update({mode:'default',tags:true});
    await finished('synced');
    console.log('Passed discovery, defaults, edit review, visibility, scoped fetch, confirmed pruning and unrelated branch preservation.');
    await api(`/mirrors/${mirror.id}`, 'DELETE');
    assert.deepEqual(await cached(webCache), []);
    assert.equal((await api('/state')).mirrors.length, 0);
    assert.equal((await api('/runs')).runs[0].mirror_id, null);
    assert.deepEqual(await refs(), ['refs/heads/next', 'refs/tags/v1']);
    const draft = {source:sourceUrl,project:'mirrors/scoped',settings:narrow,consent:true};
    await api('/check','POST',{project:'mirrors/tool'},409);
    await api('/mirrors','POST',{...draft,project:'mirrors/tool'},409);
    await api('/mirrors','POST',{...draft,consent:false},400);
    await api('/mirrors','POST',{...draft,settings:{...narrow,visibility:'public'}},400);
    await api('/check','POST',{project:draft.project});
    const added=await api('/mirrors','POST',draft,202);
    mirror.id=added.id;
    await finished('synced');
    assert.equal(scopedProject!.visibility,'internal');
    const scopedRefs=async()=> (await runGit(['-C',selectiveTarget,'for-each-ref','--format=%(refname)'])).stdout.trim();
    assert.equal(await scopedRefs(),'refs/heads/next');
    await runGit(['-C',source,'symbolic-ref','HEAD','refs/heads/experimental']);
    await git('push',source,':next');
    await api('/mirrors/'+added.id+'/sync','POST',{},202);
    assert.match((await finished('failed')).error,/Selected branch missing/);
    assert.equal(await scopedRefs(),'refs/heads/next');
    const scopedMapping='/mirrors/'+added.id;
    const current=await api(scopedMapping+'/config');
    const follow={project:draft.project,settings:{...narrow,mode:'default'},revision:current.revision,previousVisibility:'internal'};
    scopedProject!.visibility='private';
    await api(scopedMapping,'PATCH',follow,409);
    scopedProject!.visibility='internal';
    await api(scopedMapping,'PATCH',follow,202);
    await finished('synced');
    assert.equal(scopedProject!.default_branch,'experimental');
    assert.equal(await scopedRefs(),'refs/heads/experimental\nrefs/heads/next');
    await git('push',source,'HEAD:refs/heads/returned');
    await runGit(['-C',source,'symbolic-ref','HEAD','refs/heads/returned']);
    await api(scopedMapping+'/sync','POST',{},202);
    await finished('synced');
    assert.equal(scopedProject!.default_branch,'returned');
    assert.equal(await scopedRefs(),'refs/heads/experimental\nrefs/heads/next\nrefs/heads/returned');
    await api(scopedMapping,'DELETE');
    await writeFile(cfg,JSON.stringify({gitlabUrl:base,mirrors:[{
      source:sourceUrl,project:draft.project,settings:{mode:'selected',branches:['returned'],tags:false}
    }]}));
    assert.equal((await sync()).outcome,'unchanged');
    assert.equal(scopedProject!.visibility,'internal');
    console.log('Passed changing default branches, external visibility changes and CLI scoped sync.');
    console.log('Passed scoped creation, path conflicts, namespace limits, and missing branch recovery safeguards.');
    const html = await (await fetch(webUrl)).text();
    assert.match(html, /ECHO/);
    assert.match(html, /data-nav="storage"[\s\S]*data-nav="destination"/);
    assert.match(html, /rel="icon" href="\/favicon\.ico"/);
    const icon = await fetch(webUrl + '/favicon.ico');
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/x-icon');
    const ico = new Uint8Array(await icon.arrayBuffer());
    assert.deepEqual([...ico.slice(0,6)], [0,0,1,0,3,0]);
    assert.deepEqual([ico[6], ico[22], ico[38]], [16,32,48]);
    console.log('Passed web destination setup, origin checks, token storage, background Git sync, failure details, mapping edit, and removal with retained history.');

  } finally {
    web.kill();
    await web.exited;
  }
} finally {
  server.stop(true);
  await rm(root, { force: true, recursive: true });
}
