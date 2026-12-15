import { expect, test } from 'bun:test';
import { openState } from '../src/state';
import { validPolicy } from '../src/schedule';

const minute = 60_000;
const defaults = { enabled: true, minutes: 60, stagger: false, retries: 3 };
function setup() {
  const state = openState(null);
  const first = state.addMirror({ source: 'https://example.com/tool', project: 'team/tool' });
  const second = state.addMirror({ source: 'https://example.com/lib', project: 'team/lib' });
  const store = state.schedule;
  const task = () => store.list().get(first)!;
  const finish = (ok: boolean, now: number, manual = false) => {
    const attempt = manual ? 0 : task().attempt;
    const run = state.queue(
      state.mirror(first)!,
      undefined,
      manual ? 'manual' : attempt ? 'retry' : 'scheduled',
      attempt,
    );
    state.finish(run, ok ? { projectUrl: '', output: '' } : { error: 'outage' }, new Date(now).toISOString());
  };
  return { state, store, first, second, task, finish };
}
test('automation defaults off, inherits and excludes manual mirrors even on restart', () => {
  const { store, first, second, state, task } = setup();
  expect(store.policy()).toEqual({ ...defaults, enabled: false, minutes: 360, stagger: true, revision: 0 });
  expect(store.due(Date.now(), 2)).toEqual([]);
  store.override(second, 0);
  store.save(defaults, 0);
  expect(store.due(60 * minute, 2).map((t) => t.mirror)).toEqual([first]);
  store.override(first, 15, 0);
  store.save({ ...defaults, minutes: 1440 }, 0);
  expect(task().due).toBe(15 * minute);
  store.override(first, null, 0);
  expect(task().due).toBe(1440 * minute);
  state.removeMirror(first);
  expect(store.due(2000 * minute, 2)).toEqual([]);
  expect(store.list().size).toBe(1);
});
test('staggered deadlines are bounded, stable and limited by capacity', () => {
  const { store, task } = setup();
  store.save({ ...defaults, stagger: true }, 0);
  const due = task().due!;
  expect(due).toBeGreaterThan(60 * minute);
  expect(due).toBeLessThan(75 * minute);
  expect(new Set([...store.list().values()].map((t) => t.due)).size).toBe(2);
  expect(store.due(80 * minute, 1)).toHaveLength(1);
  store.save({ ...defaults, stagger: true, retries: 0 }, minute);
  expect(task().due).toBe(due);
});
test('late completion skips missed runs and retains the interval phase', () => {
  const { store, task, finish } = setup();
  store.save(defaults, 0);
  finish(true, 365 * minute);
  expect(task().due).toBe(420 * minute);
  finish(true, 370 * minute, true);
  expect(task().due).toBe(420 * minute);
});
test('failed automatic syncs back off and stop at the retry limit', () => {
  const { store, task, finish } = setup();
  store.save(defaults, 0);
  for (const [now, expected, attempt] of [
    [60, 61, 1],
    [61, 63, 2],
    [63, 67, 3],
    [67, 127, 0],
  ]) {
    finish(false, now * minute);
    expect(task().due).toBe(expected * minute);
    expect(task().attempt).toBe(attempt);
  }
  finish(false, 127 * minute);
  finish(true, 127.5 * minute, true);
  expect(task().attempt).toBe(0);
  expect(task().due).toBe(187.5 * minute);
});
test('pause and manual-only overrides prevent rescheduling in-flight work', () => {
  const { store, task, finish, first } = setup();
  store.save(defaults, 0);
  store.override(first, 0);
  finish(false, 60 * minute);
  expect(task().due).toBeNull();
  store.override(first, 1, 0);
  store.save({ ...defaults, enabled: false });
  finish(true, minute);
  expect(task().due).toBeNull();
});
test('custom interval and retry validation', () => {
  for (const minutes of [-1, 0, 1.1, 43201, NaN]) expect(validPolicy({ ...defaults, minutes })).toBe(false);
  expect(validPolicy({ ...defaults, retries: 6 })).toBe(false);
  expect(validPolicy({ ...defaults, minutes: 37, retries: 0 })).toBe(true);
});
