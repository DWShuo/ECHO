import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { privateIPv4 } from './access';
import { cacheKey, RepositoryCache } from './cache';
import { GitCommandError, runGit, packBytes } from './git';
import { GitLab, httpUrl, validateProjectPath, type GitLabDestination } from './gitlab';

const REFS = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];

export interface MirrorInput {
  source: string;
  project: string;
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
  credentials: GitLab['credentials'], stage?: (stage: SyncStage) => void,
) {
  const reset = async () => {
    await rm(path, { recursive: true, force: true });
    await runGit(['init', '--bare', '--quiet', '--', path]);
  };
  let read: number | null = 0;
  const fetch = (url: string, auth?: GitLab['credentials']) =>
    runGit(['-C', path, 'fetch', '--progress', '--prune', '--no-tags', '--no-recurse-submodules', '--', url, ...REFS], { credentials: auth });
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

async function inspect(url: string, credentials?: GitLab['credentials']) {
  const { stdout } = await runGit(['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*', 'refs/tags/*'], { credentials });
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
    const upstream = await inspect(source);
    onStage?.('Find GitLab project');
    const { project, created } = await gitlab.ensureProject(input.project, source);
    const info = { source, project: project.path_with_namespace, projectUrl, created };
    let seed: string | undefined;
    if (!created) {
      onStage?.('Compare references');
      const target = await inspect(remote, gitlab.credentials);
      if (target.refs.size === upstream.refs.size &&
          [...upstream.refs].every(([name, oid]) => target.refs.get(name) === oid)) {
        const digest = fingerprint(source, upstream.refs);
        store.remember(key, digest);
        const defaultBranch = upstream.branch;
        if (defaultBranch && project.default_branch !== defaultBranch) {
          onStage?.('Update default branch');
          await gitlab.setDefaultBranch(project, defaultBranch);
          return { ...info, digest, defaultBranch, outcome: 'updated', pushOutput: 'Default branch updated.' };
        }
        return { ...info, digest, defaultBranch, outcome: 'unchanged', pushOutput: 'Already up to date.' };
      }
      if (target.refs.size && preferSeed(mode, remote, source)) {
        const previous = store.snapshot(key);
        if (previous && fingerprint(source, target.refs) === previous) seed = previous;
      }
    }

    return store.workspace(key, async (clone, fetched, warm) => {
      const transfer = await prepare(clone, warm, source, seed, remote, gitlab.credentials, onStage);
      const { strategy } = transfer;
      const refs = await localRefs(clone);
      const digest = fingerprint(source, refs);
      fetched(digest);
      const defaultBranch = upstream.branch && refs.has('refs/heads/' + upstream.branch) ? upstream.branch : null;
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
      const result = await pushWithReadinessRetry(() => push(REFS, ['--prune']), created);
      if (defaultBranch && project.default_branch !== defaultBranch) await gitlab.setDefaultBranch(project, defaultBranch);
      store.remember(key, digest);
      const lastWrite = packBytes(result.stderr, 'Writing');
      const write = firstWrite === null || lastWrite === null ? null : firstWrite + lastWrite;
      return {
        ...info, digest, strategy, defaultBranch,
        transfer: { ...transfer, write }, outcome: created ? 'initial' : 'updated',
        pushOutput: (created ? 'Initial synchronization.' : 'Changes synchronized.') + '\nTransfer: ' + strategy + '\n' + result.stdout.trim(),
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
