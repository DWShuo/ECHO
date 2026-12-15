import { Database } from 'bun:sqlite';
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openState } from '../src/state';

const start = Date.parse('2026-12-15T00:00:00Z');
const at = (minutes: number) => new Date(start + minutes*60000).toISOString();
const ok = { projectUrl:'secret-url', output:'raw output' };
const fail = { error:'unable to access secret-url' };
const mirror = { project:'team/demo',source:'https://example.org/private.git' };
const policy = { enabled:true, minutes:1, stagger:false, retries:1 };

test('one incident survives retry, escalation and restart, then clears on success', () => {
  const dir = mkdtempSync(join(tmpdir(),'echo-status-'));
  try {
    let s = openState(dir);
    const id = s.addMirror(mirror);
    const m = s.mirror(id)!;
    s.schedule.save(policy,start);
    const read = () => s.status.snapshot(start+300000);
    expect(read().sync.next_sync_at).toBe(at(1));
    const run = s.queue(m,at(1),'scheduled');
    expect(read().sync.queued).toBe(1);
    s.stage(run,'Check source');
    expect(read().sync.running).toBe(1);
    expect(read().status).toBe('syncing');
    s.finish(run,fail,at(1));
    expect(read().sync.success_rate_24h).toBeNull();
    expect(read().alerts[0].code).toBe('mirror.source.unavailable');
    const retry = s.queue(m,at(2),'retry',1);
    expect(read().status).toBe('degraded');
    s.finish(retry,fail,at(2));
    s = openState(dir);
    expect(read().alerts).toHaveLength(1);
    expect(read().alerts[0]).toMatchObject({code:'mirror.retry.exhausted',timestamp:at(1),repository:m.project});
    expect(read().status).toBe('critical');
    expect(read().mirrors.failed).toBe(1);
    expect(JSON.stringify(read())).not.toContain('secret-url');
    s.finish(s.queue(m,at(3)),ok,at(3));
    expect(read().alerts).toEqual([]);
    expect(read().status).toBe('healthy');
    expect(read().sync.success_rate_24h).toBe(50);
    expect(read().sync.last_success_at).toBe(at(3));
    expect(read().mirrors).toEqual({total:1,synced:1,failed:0});
    expect(s.status.snapshot(start+2*86400000).sync.success_rate_24h).toBeNull();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('successful retry counts once, manual mirrors count, no truncation at UI limits', () => {
  const s = openState(null);
  const m = s.mirror(s.addMirror(mirror))!;
  s.schedule.save(policy,start);
  s.finish(s.queue(m,at(1),'scheduled'),fail,at(1));
  s.finish(s.queue(m,at(2),'retry',1),ok,at(2));
  s.schedule.override(m.id,0);
  const read = () => s.status.snapshot(start+60000*200);
  expect(read().sync.success_rate_24h).toBe(100);
  expect(read().sync.next_sync_at).toBeNull();
  for(let i=3;i<103;i++) s.finish(s.queue(m,at(i)),ok,at(i));
  s.finish(s.queue(m,at(103)),fail,at(103));
  expect(read().sync.success_rate_24h).toBe(99.02);
  s.removeMirror(m.id);
  expect(read().alerts).toEqual([]);
});

test('global health, disk thresholds, stale measurements', () => {
  const s = openState(null).status;
  const read = () => s.snapshot(start+1000);
  expect(read().status).toBe('disabled');
  expect(read().gitlab_connected).toBeNull();
  const disk = {blocks:100,bsize:1024,bfree:10,bavail:8};
  s.filesystem(disk,start);
  expect(read().storage).toEqual({used_bytes:92160,total_bytes:102400});
  expect(read().status).toBe('degraded');
  s.filesystem({...disk,bavail:3},start+100);
  expect(read().alerts[0].timestamp).toBe(at(0));
  expect(read().status).toBe('critical');
  s.gitlab('authentication.failed',start);
  expect(read().gitlab_connected).toBe(false);
  expect(read().alerts).toHaveLength(2);
  s.gitlab(null,start);
  s.filesystem({...disk,bavail:10},start);
  expect(read().alerts).toEqual([]);
  expect(read().gitlab_connected).toBe(true);
  expect(s.snapshot(start+121000).gitlab_connected).toBeNull();
});

test('upgrade preserves Activity and counts a historical retry sequence once', () => {
  const dir = mkdtempSync(join(tmpdir(),'echo-upgrade-'));
  try {
    const s = openState(dir);
    const m = s.mirror(s.addMirror(mirror))!;
    s.schedule.save(policy,start);
    s.finish(s.queue(m,at(1),'scheduled'),fail,at(1));
    s.finish(s.queue(m,at(2),'retry',1),ok,at(2));
    const db = new Database(join(dir,'mirror.sqlite3'));
    db.exec('ALTER TABLE runs DROP COLUMN outcome; DROP TABLE health_alerts');
    db.close();
    const upgraded = openState(dir);
    expect(upgraded.runs(m.id)).toHaveLength(2);
    expect(upgraded.status.snapshot(start+180000).sync.success_rate_24h).toBe(100);
    upgraded.status.gitlab('gitlab.unavailable',start);
    const reopened = openState(dir).status;
    expect(reopened.snapshot().alerts[0].timestamp).toBe(at(0));
    reopened.gitlab(null);
    expect(reopened.snapshot().alerts).toEqual([]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
