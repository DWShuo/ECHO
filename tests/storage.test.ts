import { expect,test } from 'bun:test';
import { openState } from '../src/state';
import { packBytes } from '../src/git';
import { day } from '../src/storage';

test('pack estimates respect missing and rounded progress', () => {
  expect(packBytes('Receiving objects: 100% (20/20), 1.50 MiB | 1.50 MiB/s','Receiving')).toBe(1572864);
  expect(packBytes('Unpacking objects: 100% (1/1), 222 bytes, done.','Receiving')).toBe(222);
  expect(packBytes('Writing objects: 100% (1/1), 222 bytes, done.','Writing')).toBe(222);
  expect(packBytes('remote: Receiving objects: 100% (20/20), 15 MiB','Receiving')).toBeNull();
  expect(packBytes('','Writing')).toBeNull();
});

test('seven day activity uses an opening sample and excludes checks from hit rate', () => {
  const state = openState(null);
  const now=Date.now();
  const input={project:'demo/tool',source:'https://example.org/tool.git'};
  const m={...input,id:state.addMirror(input)};
  state.storage.record(1,1,'Cached',m,now-12*day);
  state.storage.record(3,2,'Updated',m,now-10*day);
  state.storage.record(0,-3,'Expired',m,now-day);
  state.storage.prune(now);
  for (const strategy of ['gitlab','incremental','unchanged','default']) {
    const run=state.queue(m);
    state.storage.transfer(run,{strategy,source:null,read:0,write:0},now);
  }
  const summary=state.storage.report(now);
  expect(summary.stats).toEqual({hits:1,attempts:2});
  expect(summary.latest[0].strategy).toBe('incremental');
  expect(summary.samples.map(s=>s.total)).toEqual([3,0]);
  expect(summary.events).toHaveLength(1);
  state.storage.observe(m.id,'a',now);
  state.storage.observe(m.id,'b',now+1);
  state.storage.observe(m.id,'b',now+2);
  expect(state.storage.changes().get(m.id)).toBe(now+1);
});
