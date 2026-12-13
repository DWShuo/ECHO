import { createHash } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GitCommandError, runGit } from './git';
import { GitLab, httpUrl, validateProjectPath, type GitLabDestination } from './gitlab';

const REFS = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];

export interface MirrorInput {
  source: string;
  project: string;
}

export const syncStages = ['Fetch source', 'Find GitLab project', 'Push branches and tags'] as const;
type SyncStage = typeof syncStages[number];

export async function syncMirror(
  destination: GitLabDestination,
  input: MirrorInput,
  dataDir: string,
  onStage?: (stage: SyncStage) => void,
) {
  const gitlab = new GitLab(destination);
  const source = httpUrl(input.source).href;
  const parts = validateProjectPath(input.project);
  const key = createHash('sha256').update(`${gitlab.base}/${input.project.toLowerCase()}`).digest('hex');
  const clone = resolve(dataDir, `${key}.git`);
  const lockPath = `${clone}.lock`;
  await mkdir(dataDir, { recursive: true });
  const lock = await open(lockPath, 'wx').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error(`Another sync holds ${lockPath}.`);
    throw error;
  });

  try {
    onStage?.('Fetch source');
    // An init followed by a fetch gives us a bare cache containing only heads and tags.
    await runGit(['init', '--bare', '--quiet', '--', clone]);
    await runGit(['-C', clone, 'fetch', '--prune', '--no-tags', '--no-recurse-submodules', '--', source, ...REFS]);
    const { stdout: head } = await runGit(['ls-remote', '--symref', '--', source, 'HEAD']);
    const { stdout: refs } = await runGit(['-C', clone, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']);
    const refSet = new Set(refs.trim().split('\n').filter(Boolean));
    const headRef = head.match(/^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m)?.[1];
    const defaultRef = headRef && refSet.has(headRef) ? headRef : undefined;
    const defaultBranch = defaultRef?.slice('refs/heads/'.length);

    onStage?.('Find GitLab project');
    const { project, created } = await gitlab.ensureProject(input.project, source);
    const projectUrl = `${gitlab.base}/${parts.map(encodeURIComponent).join('/')}`;
    const push = (refspecs: string[], options: string[]) => runGit(
      ['-C', clone, 'push', '--porcelain', '--atomic', ...options, '--', `${projectUrl}.git`, ...refspecs],
      { credentials: gitlab.credentials },
    );

    onStage?.('Push branches and tags');
    // GitLab refuses to delete its current default branch. Install the replacement first.
    if (project.default_branch && !refSet.has(`refs/heads/${project.default_branch}`) && defaultRef && defaultBranch) {
      await push([`+${defaultRef}:${defaultRef}`], []);
      await gitlab.setDefaultBranch(project, defaultBranch);
      project.default_branch = defaultBranch;
    }

    const { stdout } = await pushWithReadinessRetry(() => push(REFS, ['--prune']), created);
    if (defaultBranch && project.default_branch !== defaultBranch) {
      await gitlab.setDefaultBranch(project, defaultBranch);
    }

    return {
      source,
      project: project.path_with_namespace,
      projectUrl,
      created,
      defaultBranch: defaultBranch ?? null,
      pushOutput: stdout.trim(),
    };
  } finally {
    await lock.close();
    await rm(lockPath);
  }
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
