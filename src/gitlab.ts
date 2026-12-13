export interface GitLabDestination {
  url: string;
  token: string;
}

export interface Project {
  id: number;
  path_with_namespace: string;
  description: string | null;
  archived: boolean;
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

  private async findProject(path: string): Promise<Project | null> {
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

  async ensureProject(path: string, source: string): Promise<{ project: Project; created: boolean }> {
    const parts = validateProjectPath(path);
    const name = parts.pop()!;
    const namespace = parts.join('/');
    const description = `Mirror of ${source}`;
    const existing = await this.findProject(path);
    if (existing) {
      verifyProject(existing, path, description);
      return { project: existing, created: false };
    }

    const username = await this.account();
    const group = namespace.toLowerCase() === username.toLowerCase()
      ? null
      : await this.request<{ id: number }>(`/groups/${encodeURIComponent(namespace)}`);
    const project = await this.request<Project>('/projects', 'POST', {
      name,
      path: name,
      description,
      visibility: 'private',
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

function verifyProject(project: Project, path: string, description: string): void {
  if (project.path_with_namespace.toLowerCase() !== path.toLowerCase() || project.description !== description) {
    throw new Error(`GitLab project ${path} already exists and was not created for this source. Choose a dedicated project path.`);
  }
  if (project.archived) throw new Error(`GitLab project ${path} is archived.`);
}
