import { createHash } from 'node:crypto';
import { GitLab, verifyProject, type GitLabDestination } from './gitlab';
import { inspect } from './mirror';
import { levels, settings, plan, type Managed, type Visibility } from './scope';
import type { openState } from './state';

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function sample() {
  const names = ['main', 'develop', 'experimental', 'staging', 'feature/new-ui', 'release/v2'].map(
    (b) => 'refs/heads/' + b,
  );
  for (let i = 0; i < 12; i++) names.push('refs/tags/v1.' + i + '.0');
  return { branch: 'main', refs: new Map(names.map((name) => [name, 'demo'])) };
}

export function editor(state: ReturnType<typeof openState>, target: GitLabDestination, demo: boolean) {
  const gitlab = new GitLab(target);
  const sourceRefs = (source: string, signal: AbortSignal) => (demo ? sample() : inspect(source, undefined, signal));
  async function discover(source: string, signal: AbortSignal) {
    const { refs, branch } = await sourceRefs(source, signal);
    const branches = [...refs.keys()].filter((r) => r.startsWith('refs/heads/')).map((r) => r.slice(11));
    return { branches, branch, tags: refs.size - branches.length };
  }
  async function namespaces() {
    return demo
      ? ['mirror-bot', 'upstream', 'homelab', 'infrastructure/networking'].map((path, i) => ({
          path,
          kind: i === 0 ? 'Personal' : path.includes('/') ? 'Subgroup' : 'Group',
          visibility: i === 2 ? 'private' : 'public',
        }))
      : gitlab.namespaces();
  }
  async function allowed(project: string, visibility: Visibility) {
    const limit = demo
      ? (await namespaces()).find((g) => g.path === project.slice(0, project.lastIndexOf('/')))?.visibility
      : (await gitlab.namespace(project))?.visibility;
    if (limit && levels.indexOf(visibility) > levels.indexOf(limit as Visibility))
      throw new RequestError('Visibility cannot exceed the GitLab group visibility (' + limit + ').');
  }
  async function available(project: string) {
    if (!demo && (await gitlab.findProject(project)))
      throw new RequestError('GitLab project already exists. Choose another name.', 409);
  }
  function version(id: number) {
    return createHash('sha256')
      .update(JSON.stringify([state.mirror(id)?.revision, state.managed(id)]))
      .digest('hex');
  }
  async function config(id: number) {
    const mirror = state.mirror(id);
    if (!mirror) throw new RequestError('Mirror not found.', 404);
    const managed = state.managed(id);
    const revision = version(id);
    const project = demo ? null : await gitlab.findProject(mirror.project);
    // Permit remapping a broken project, but never write to it in place.
    let blocked = '';
    if (project) {
      if (managed.newOnly || (managed.projectId && managed.projectId !== project.id))
        blocked = 'This path belongs to another project.';
      try {
        verifyProject(project, mirror.project, 'Mirror of ' + mirror.source);
      } catch (e) {
        blocked = (e as Error).message;
      }
    } else if (!demo && managed.projectId) blocked = 'The GitLab project is no longer accessible.';
    return {
      revision,
      blocked,
      pending: Boolean(managed.remove?.length || managed.visibilityChange),
      visibility: (blocked ? undefined : project?.visibility) ?? mirror.visibility ?? mirror.settings.visibility,
      projectId: project?.id ?? managed.projectId,
      refs: managed.refs.map(([ref]) => ref),
      settings: mirror.settings,
      project: mirror.project,
    };
  }
  async function prepare(
    input: Record<string, unknown>,
    source: string,
    project: string,
    signal: AbortSignal,
    id?: number,
  ) {
    const next = settings(input.settings);
    const previous = id ? await config(id) : null;
    const same = previous?.project === project;
    if (previous && (input.revision !== previous.revision || input.previousVisibility !== previous.visibility))
      throw new RequestError('Mirror or GitLab visibility changed. Reopen the editor.', 409);
    if (same && previous?.blocked) throw new RequestError(previous.blocked, 409);
    if (!same) await available(project);
    if (!same || previous?.visibility !== next.visibility) await allowed(project, next.visibility);
    const before = same ? previous!.visibility : 'private';
    if (levels.indexOf(next.visibility) > levels.indexOf(before) && input.consent !== true)
      throw new RequestError('Confirm the wider project visibility.');
    const scope = plan(next, await sourceRefs(source, signal));
    const managed: Managed = { refs: [], newOnly: true, selective: true };
    if (same && id && previous!.projectId) {
      managed.projectId = previous!.projectId;
      delete managed.newOnly;
      managed.refs = state.managed(id).refs;
      if (before !== next.visibility) managed.visibilityChange = { from: before, to: next.visibility };
      if (input.remove) {
        const excluded = managed.refs.filter(([ref]) => !scope.includes(ref));
        if (
          !excluded.length ||
          input.typed !== project ||
          JSON.stringify(input.remove) !== JSON.stringify(excluded.map(([r]) => r))
        )
          throw new RequestError('Review the excluded references and type the exact project path.');
        managed.remove = excluded;
      }
    }
    if (id && version(id) !== previous!.revision) throw new RequestError('Mirror changed. Reopen the editor.', 409);
    return { next, managed, visibility: same ? before : undefined };
  }
  return { discover, namespaces, config, prepare, allowed, available };
}
