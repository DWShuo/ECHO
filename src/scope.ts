export const levels = ['private', 'internal', 'public'] as const;
export type Visibility = (typeof levels)[number];
export interface Settings {
  mode: 'all' | 'default' | 'selected';
  branches: string[];
  defaultBranch: string | null;
  tags: boolean;
  visibility: Visibility;
}
export interface Defaults {
  namespace: string;
  auto: boolean;
  mode: Settings['mode'];
  tags: boolean;
  visibility: Visibility;
}
export type Refs = Map<string, string>;
export interface Managed {
  projectId?: number;
  refs: [string, string][];
  remove?: [string, string][];
  visibilityChange?: { from: Visibility; to: Visibility };
  selective?: boolean;
  newOnly?: boolean;
}
export function settings(value: unknown = {}, defaults = false): Settings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid mirror settings.');
  const { mode = 'all', branches = [], tags = true, defaultBranch = null, visibility = 'private' } = value as Settings;
  if (!['all', 'default', 'selected'].includes(mode) || !levels.includes(visibility) || typeof tags !== 'boolean')
    throw new Error('Invalid branch mode, visibility or tag setting.');
  if (defaults || mode !== 'selected') return { mode, branches: [], defaultBranch: null, tags, visibility };
  if (
    !Array.isArray(branches) ||
    !branches.length ||
    branches.some(
      (b) =>
        typeof b !== 'string' ||
        !b ||
        b.startsWith('-') ||
        b.includes('..') ||
        b.includes('@{') ||
        /[\x00-\x20\x7f~^:?*\[\\]/.test(b) ||
        b.endsWith('.') ||
        b.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.lock')),
    )
  )
    throw new Error('Select at least one valid branch.');
  const names = [...new Set(branches)].sort();
  const head = defaultBranch ?? (names.length === 1 ? names[0] : null);
  if (!head || !names.includes(head)) throw new Error('Choose a default branch from the selected branches.');
  return { mode, branches: names, defaultBranch: head, tags, visibility };
}

export function plan(s: Settings, upstream: { refs: Refs; branch: string | null }) {
  const head = s.mode === 'selected' ? s.defaultBranch : upstream.branch;
  if (s.mode === 'default' && !head) throw new Error('Source default branch unavailable. GitLab copy preserved.');
  const names = s.mode === 'all' ? [] : s.mode === 'default' ? [head!] : s.branches;
  const heads = new Set(names.map((b) => 'refs/heads/' + b));
  for (const ref of heads)
    if (!upstream.refs.has(ref))
      throw new Error(
        'Selected branch missing: ' + ref.slice(11) + '. GitLab copy preserved. Edit the mirror to continue.',
      );
  const includes = (ref: string) =>
    ref.startsWith('refs/tags/') ? s.tags : ref.startsWith('refs/heads/') && (s.mode === 'all' || heads.has(ref));
  const full = s.mode === 'all' && s.tags;
  const filter = (refs: Refs) => (full ? refs : new Map([...refs].filter(([ref]) => includes(ref))));
  const refs = filter(upstream.refs);
  if (!full && ![...refs.keys()].some((ref) => ref.startsWith('refs/heads/')))
    throw new Error('Source has no matching branches. GitLab copy preserved.');
  const specs = (s.mode === 'all' ? ['refs/heads/*'] : [...heads])
    .concat(s.tags ? ['refs/tags/*'] : [])
    .map((ref) => '+' + ref + ':' + ref);
  return { head, includes, filter, full, refs, specs };
}

// Deletions in selective mode must match a previously synchronized object.
// Excluding a ref via an edit relinquishes management unless explicitly approved.
export function removals(managed: Managed, scope: ReturnType<typeof plan>, target: Refs) {
  const approved = new Map(managed.remove);
  const result: [string, string][] = [];
  for (const [ref, oid] of managed.refs) {
    if (scope.refs.has(ref) || !target.has(ref)) continue;
    if (!scope.includes(ref) && approved.get(ref) !== oid) continue;
    if (target.get(ref) !== oid) throw new Error('GitLab changed ' + ref + '. Refusing to delete it.');
    result.push([ref, oid]);
  }
  return result;
}
