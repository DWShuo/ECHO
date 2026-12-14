import type { Visibility } from './scope';
export interface GitLabDestination {
  url: string;
  token: string;
}

export interface Project {
  id: number;
  path_with_namespace: string;
  description: string | null;
  archived: boolean;
  visibility?: Visibility;
  default_branch: string | null;
}

export function httpUrl(value: string): URL {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) URL without credentials, query parameters, or a fragment.');
  }
  return url;
}

export function validateProjectPath(value: string): string[] {
  const parts = value.split('/');
  if (parts.length < 2 || parts.some((part) => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part))) {
    throw new Error('Set project to a GitLab namespace and project path, such as upstream-mirrors/tool.');
  }
  return parts;
}

export class GitLabError extends Error {
  constructor(public readonly status: number, method: string, route: string) {
    super(`GitLab ${method} ${route} returned HTTP ${status}.`);
  }
}

export class GitLab {
  readonly base: string;
  readonly credentials: { username: string; token: string };

  constructor(destination: GitLabDestination) {
    if (!destination.token?.trim()) throw new Error('A GitLab access token is required.');
    this.base = httpUrl(destination.url).href.replace(/\/+$/, '');
    this.credentials = { username: 'oauth2', token: destination.token };
  }

  private async request<T>(route: string, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(`${this.base}/api/v4${route}`, {
      method,
      headers: {
        'PRIVATE-TOKEN': this.credentials.token,
        Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new GitLabError(response.status, method, route);
    return response.json() as Promise<T>;
  }

  async findProject(path: string): Promise<Project | null> {
    try {
      return await this.request<Project>(`/projects/${encodeURIComponent(path)}`);
    } catch (error) {
      if (error instanceof GitLabError && error.status === 404) return null;
      throw error;
    }
  }

  async account(): Promise<string> {
    const { username } = await this.request<{ username: string }>('/user');
    if (!username) throw new Error('GitLab did not return an account for this token.');
    return username;
  }

  async namespaces() {
    const account = await this.account();
    const options = [{path: account, visibility: 'public' as Visibility, kind:'Personal'}];
    for (let page=1; ; page++) {
      const groups = await this.request<{full_path:string; visibility:Visibility; project_creation_level?:string}[]>(
        '/groups?all_available=false&min_access_level=30&per_page=100&page='+page);
      for (const group of groups) {
        if (group.project_creation_level === 'noone') continue;
        options.push({path:group.full_path, visibility:group.visibility, kind:group.full_path.includes('/')?'Subgroup':'Group'});
      }
      if (groups.length < 100) break;
    }
    return options;
  }

  async namespace(path:string) {
    const parts = validateProjectPath(path);
    parts.pop();
    const namespace = parts.join('/');
    if (namespace.toLowerCase() === (await this.account()).toLowerCase()) return null;
    const group = await this.request<{id:number; visibility?:Visibility; project_creation_level?:string}>('/groups/'+encodeURIComponent(namespace));
    if (group.project_creation_level === 'noone') throw new Error('Project creation is disabled for this group.');
    return group;
  }

  async setVisibility(project:Project, visibility:Visibility) {
    const updated = await this.request<Project>('/projects/'+project.id,'PUT',{visibility});
    if (updated.visibility !== visibility) throw new Error('GitLab did not apply the requested visibility.');
    project.visibility = visibility;
  }

  async ensureProject(path: string, source: string, visibility:Visibility = 'private', newOnly = false, knownId?: number): Promise<{ project: Project; created: boolean }> {
    const parts = validateProjectPath(path);
    const name = parts.pop()!;
    const description = `Mirror of ${source}`;
    const existing = await this.findProject(path);
    if (existing) {
      if (newOnly) throw new Error('GitLab project already exists. Choose an unused path.');
      verifyProject(existing, path, description);
      return { project: existing, created: false };
    }

    if (knownId) throw new Error('Previously synced GitLab project not found. Check access and mapping.');
    const group = await this.namespace(path);
    const project = await this.request<Project>('/projects', 'POST', {
      name,
      path: name,
      description,
      visibility,
      initialize_with_readme: false,
      ...(group && { namespace_id: group.id }),
    });
    verifyProject(project, path, description);
    return { project, created: true };
  }

  async setDefaultBranch(project: Project, branch: string): Promise<void> {
    await this.request(`/projects/${project.id}`, 'PUT', { default_branch: branch });
  }
}

export function verifyProject(project: Project, path: string, description: string): void {
  if (project.path_with_namespace.toLowerCase() !== path.toLowerCase() || project.description !== description) {
    throw new Error(`GitLab project ${path} already exists and was not created for this source. Choose a dedicated project path.`);
  }
  if (project.archived) throw new Error(`GitLab project ${path} is archived.`);
}
