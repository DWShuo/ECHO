import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { privateIPv4 } from './access';
import { cacheKey, RepositoryCache } from './cache';
import { GitCommandError, runGit, packBytes } from './git';
import { GitLab, httpUrl, validateProjectPath, type GitLabDestination } from './gitlab';

import { levels, plan, removals, settings, type Managed, type Settings, type Visibility } from './scope';

export interface MirrorInput {
  source: string;
  project: string;
  settings?: Partial<Settings>;
}

export const syncStages = ['Check source', 'Find GitLab project', 'Compare references', 'Fetch source', 'Push branches and tags'] as const;
type SyncStage = typeof syncStages[number] | 'Update default branch' | 'Rebuild from GitLab' | 'Rebuild from source' | 'Recover cache';

export function rebuildMode(value = process.env.ECHO_CACHE_REBUILD || 'auto') {
  if (value !== 'auto' && value !== 'gitlab' && value !== 'upstream') throw new Error('Invalid ECHO_CACHE_REBUILD.');
  return value;
}

function local(url: string) {
  const host = new URL(url).hostname;
  return privateIPv4(host) || ['localhost', '127.0.0.1', '[::1]'].includes(host) || /\.(local|lan|home\.arpa)$/.test(host);
}

export function preferSeed(mode: ReturnType<typeof rebuildMode>, remote: string, source: string) {
  return mode === 'gitlab' || (mode === 'auto' && local(remote) && !local(source));
}

// Only use a complete GitLab snapshot previously seen at this public source.
// Never advertise destination-only commits to an upstream during negotiation.
function fingerprint(source: string, refs: Map<string, string>) {
  const hash = createHash('sha256').update(source + '\n');
  for (const name of [...refs.keys()].sort()) hash.update(name + ' ' + refs.get(name) + '\n');
  return hash.digest('hex');
}

async function localRefs(path: string) {
  const { stdout } = await runGit(['-C', path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']);
  const refs = new Map<string, string>();
  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const [name, oid] = line.split(' ');
    refs.set(name, oid);
  }
  return refs;
}

async function prepare(
  path: string, warm: boolean, source: string, seed: string | undefined, remote: string,
  specs: string[], credentials: GitLab['credentials'], stage?: (stage: SyncStage) => void,
) {
  const reset = async () => {
    await rm(path, { recursive: true, force: true });
    await runGit(['init', '--bare', '--quiet', '--', path]);
  };
  let read: number | null = 0;
  const fetch = (url: string, auth?: GitLab['credentials']) =>
    runGit(['-C', path, 'fetch', '--progress', '--prune', '--no-tags', '--no-recurse-submodules', '--', url, ...specs], { credentials: auth });
  if (warm) {
    try {
      await runGit(['-C', path, 'fsck', '--connectivity-only', '--no-dangling']);
    } catch {
      stage?.('Recover cache');
      warm = false;
    }
  }
  let strategy = warm ? 'incremental' : 'upstream';
  if (!warm) {
    await reset();
    if (seed) {
      stage?.('Rebuild from GitLab');
      try {
        read = packBytes((await fetch(remote, credentials)).stderr, 'Receiving');
        if (fingerprint(source, await localRefs(path)) !== seed) throw new Error('GitLab changed during rebuild.');
        strategy = 'gitlab';
      } catch (error) {
        if (/no space left|ENOSPC/i.test(String(error))) throw error;
        read = null;
        stage?.('Rebuild from source');
        await reset();
      }
    }
  }
  stage?.('Fetch source');
  const upstream = packBytes((await fetch(source)).stderr, 'Receiving');
  return { strategy, read, source: upstream };
}

export async function inspect(url: string, credentials?: GitLab['credentials'], signal?:AbortSignal) {
  const { stdout } = await runGit(['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*', 'refs/tags/*'], { credentials, signal, timeout:30_000 });
  const refs = new Map<string, string>();
  let head: string | undefined;
  for (const line of stdout.split('\n')) {
    const [value, name] = line.split('\t');
    if (name === 'HEAD' && value.startsWith('ref: refs/heads/')) head = value.slice(5);
    if (name && /^refs\/(heads|tags)\//.test(name) && !name.endsWith('^{}')) refs.set(name, value);
  }
  return { refs, branch: head && refs.has(head) ? head.slice('refs/heads/'.length) : null };
}

export async function syncMirror(
  destination: GitLabDestination,
  input: MirrorInput,
  dataDir: string | RepositoryCache,
  onStage?: (stage: SyncStage) => void,
  managed: Managed = {refs:[]},
  record?: (managed:Managed, visibility?:Visibility) => void,
) {
  const gitlab = new GitLab(destination);
  const source = httpUrl(input.source).href;
  const parts = validateProjectPath(input.project);
  const key = cacheKey(gitlab.base, input.project);
  const projectUrl = gitlab.base + '/' + parts.map(encodeURIComponent).join('/');
  const remote = projectUrl + '.git';
  const cache = typeof dataDir === 'string' ? new RepositoryCache(dataDir) : dataDir;
  const mode = rebuildMode();

  return cache.target(key, async store => {
    await store.trim();
    onStage?.('Check source');
    const config = settings(input.settings);
    const upstream = await inspect(source);
    const scope = plan(config, upstream);
    const defaultBranch = scope.head;
    const digest = fingerprint(source, scope.refs);
    const scopeKey = createHash('sha256').update(JSON.stringify([source,scope.specs])).digest('hex');
    await store.selectScope(key, scopeKey, scope.full);
    onStage?.('Find GitLab project');
    const { project, created } = await gitlab.ensureProject(input.project, source, config.visibility, managed.newOnly, managed.projectId);
    if (managed.projectId && managed.projectId !== project.id && !created)
      throw new Error('The GitLab project ID has changed. Review the mapping before syncing.');
    const selective = !scope.full || managed.selective;
    if (created) {
      managed = {projectId:project.id, selective, refs:[]};
      record?.(managed, project.visibility);
    }
    if (created && project.visibility && project.visibility!==config.visibility)
      throw new Error('GitLab created the project with different visibility. Review access before syncing.');
    const change = managed.visibilityChange;
    if (change && project.visibility !== change.from && project.visibility !== change.to)
      throw new Error('Visibility changed in GitLab. Review the mirror settings again.');
    if (change && levels.indexOf(change.to)<levels.indexOf(change.from) && project.visibility!==change.to)
      await gitlab.setVisibility(project,change.to);
    const matches = (refs:Map<string,string>) => (selective || refs.size===scope.refs.size) &&
      [...scope.refs].every(([name,oid])=>refs.get(name)===oid);
    const finish = async () => {
      if (change && project.visibility !== change.to) {
        const current = await gitlab.findProject(input.project);
        if (!current || current.id!==project.id || current.visibility!==change.from)
          throw new Error('GitLab access changed during sync. Review the project before widening visibility.');
        await gitlab.setVisibility(project, change.to);
      }
      store.remember(key, digest);
      record?.({projectId:project.id, selective, refs:[...scope.refs]}, project.visibility);
    };
    const info = { source, project: project.path_with_namespace, projectUrl, created, defaultBranch, digest };
    let seed: string | undefined;
    let deletions: [string,string][] = [];
    if (!created) {
      onStage?.('Compare references');
      const target = await inspect(remote, gitlab.credentials);
      const relevant = scope.filter(target.refs);
      if (selective) deletions = removals(managed, scope, target.refs);
      if (!deletions.length && matches(relevant)) {
        const updateHead = defaultBranch && project.default_branch !== defaultBranch;
        if (updateHead) {
          onStage?.('Update default branch');
          await gitlab.setDefaultBranch(project, defaultBranch);
        }
        await finish();
        const updated = updateHead || change;
        return { ...info, transfer:undefined, outcome: updated ? 'updated' : 'unchanged',
          pushOutput: change ? 'Visibility updated.' : updateHead ? 'Default branch updated.' : 'Already up to date.' };
      }
      if (relevant.size && preferSeed(mode, remote, source)) {
        const previous = store.snapshot(key);
        if (previous && fingerprint(source, relevant) === previous) seed = previous;
      }
    }

    return store.workspace(key, async (clone, fetched, warm) => {
      const transfer = await prepare(clone, warm, source, seed, remote, scope.specs, gitlab.credentials, onStage);
      const { strategy } = transfer;
      const refs = await localRefs(clone);
      if (fingerprint(source, refs) !== digest)
        throw new Error('Source changed during fetch. Retry to sync the latest references.');
      fetched(digest);
      const push = (refspecs: string[], options: string[]) => runGit(
        ['-C', clone, 'push', '--progress', '--porcelain', '--atomic', ...options, '--', remote, ...refspecs],
        { credentials: gitlab.credentials },
      );

      onStage?.('Push branches and tags');
      let firstWrite: number | null = 0;
      // GitLab refuses to delete its current default branch. Install the replacement first.
      if (project.default_branch && !refs.has('refs/heads/' + project.default_branch) && defaultBranch) {
        const ref = 'refs/heads/' + defaultBranch;
        firstWrite = packBytes((await push(['+' + ref + ':' + ref], [])).stderr, 'Writing');
        await gitlab.setDefaultBranch(project, defaultBranch);
        project.default_branch = defaultBranch;
      }
      const specs = [...scope.specs, ...deletions.map(([ref])=>':'+ref)];
      const options = !selective ? ['--prune'] :
        deletions.map(([ref,oid])=>'--force-with-lease='+ref+':'+oid);
      const result = await pushWithReadinessRetry(() => push(specs, options), created);
      if (defaultBranch && project.default_branch !== defaultBranch) await gitlab.setDefaultBranch(project, defaultBranch);
      const verified = (await inspect(remote, gitlab.credentials)).refs;
      if (!matches(verified) || deletions.some(([ref])=>verified.has(ref)))
        throw new Error('GitLab verification failed. Check protected references and retry.');
      await finish();
      const lastWrite = packBytes(result.stderr, 'Writing');
      const write = firstWrite === null || lastWrite === null ? null : firstWrite + lastWrite;
      return {
        ...info, strategy,
        transfer: { ...transfer, write }, outcome: created ? 'initial' : 'updated',
        pushOutput: (created ? 'Initial synchronization.' : 'Changes synchronized.') + '\nTransfer: ' + strategy +
          '\nManaged ' + refs.size + ' of ' + upstream.refs.size + ' source references.\n' + result.stdout.trim(),
      };
    });
  });
}
async function pushWithReadinessRetry<T>(push: () => Promise<T>, created: boolean): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await push();
    } catch (error) {
      if (!created || attempt >= 6 || !(error instanceof GitCommandError) ||
          !/not found|could not be found|does not exist|does not appear to be a git repository/i.test(error.message)) {
        throw error;
      }
      await Bun.sleep(2000);
    }
  }
}
