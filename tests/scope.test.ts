import { expect, test } from 'bun:test';
import { plan, removals, settings } from '../src/scope';
import { openState } from '../src/state';

const refs = new Map([
  ['refs/heads/main', 'a'],
  ['refs/heads/feature/ui', 'b'],
  ['refs/tags/v1', 'c'],
]);
test('defaults and branch validation', () => {
  expect(settings()).toEqual({ mode: 'all', branches: [], tags: true, defaultBranch: null, visibility: 'private' });
  for (const branch of [
    '',
    '-flag',
    'a..b',
    'foo.lock',
    'main:refs/heads/b',
    '*',
    'a b',
    'a\\b',
    'x\n',
    'foo/.bar',
    'foo@{1}',
  ])
    expect(() => settings({ mode: 'selected', branches: [branch] })).toThrow();
  expect(() => settings({ mode: 'selected', branches: ['a', 'b'] })).toThrow();
  expect(() => settings({ mode: 'selected', branches: ['main'], defaultBranch: 'other' })).toThrow();
  expect(() => settings({ visibility: 'anonymous' })).toThrow();
  expect(() => settings({ tags: 'false' })).toThrow();
});
test('default tracks source HEAD and keeps old branch, missing selections abort', () => {
  const config = settings({ mode: 'default', tags: false });
  const next = plan(config, { refs, branch: 'feature/ui' });
  expect(next.specs).toEqual(['+refs/heads/feature/ui:refs/heads/feature/ui']);
  expect(removals({ refs: [...refs] }, next, refs)).toEqual([]);
  expect(() => plan(config, { refs, branch: null })).toThrow();
  expect(() => plan(settings({ mode: 'selected', branches: ['gone'] }), { refs, branch: 'main' })).toThrow();
});
test('only unchanged, approved exclusions can be deleted', () => {
  const scope = plan(settings({ mode: 'selected', branches: ['main'], tags: false }), { refs, branch: 'main' });
  const managed = { refs: [...refs], remove: [['refs/tags/v1', 'c'] as [string, string]] };
  expect(removals(managed, scope, refs)).toEqual(managed.remove);
  expect(() => removals(managed, scope, new Map(refs).set('refs/tags/v1', 'd'))).toThrow();
});
test('mirror removal forgets ownership and keeps new mirror defaults independent', () => {
  const state = openState(null);
  const id = state.addMirror({ source: 'https://example.org/a', project: 'team/a' }, { refs: [...refs] });
  state.saveDefaults({ namespace: 'team', auto: true, mode: 'default', tags: false, visibility: 'internal' });
  expect(state.mirror(id)?.settings).toEqual(settings());
  state.removeMirror(id);
  expect(state.managed(id).refs).toEqual([]);
});
