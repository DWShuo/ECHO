import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adminAccess } from '../src/admin';
import { accessPolicy, allowDestination } from '../src/access';

test('existing admin.password is preserved until explicitly changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echo-access-'));
  try {
    const file = join(dir, 'admin.password');
    const legacy = 'existing-generated-secret';
    writeFileSync(file, legacy + '\n');
    const old = new Request('http://localhost/', { headers: { authorization: 'Basic ' + btoa('admin:' + legacy) } });
    const admin = adminAccess(dir, false);
    expect(admin.needsSetup()).toBe(false);
    expect(await admin.authenticated(old)).toBe(true);
    await expect(admin.update(old, {}, true)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(legacy + '\n');
    const password = 'new secret';
    await admin.update(old, { current: legacy, password, confirm: password }, false);
    const restart = adminAccess(dir, false);
    expect(await restart.authenticated(old)).toBe(false);
    expect(await restart.login(old, password)).toContain('HttpOnly');
    expect(readFileSync(file, 'utf8')).toStartWith('$argon2id$');
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('concurrent first launches cannot replace a password', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echo-race-'));
  try {
    const admin = adminAccess(dir, true);
    const request = new Request('https://echo.example/');
    const set = (password: string) => admin.update(request, {password, confirm:password}, true);
    const results = await Promise.allSettled([set('first-secret'), set('second-secret')]);
    expect(results.map(r=>r.status)).toEqual(['fulfilled', 'rejected']);
    expect(await adminAccess(dir,true).login(request,'first-secret')).toContain('Secure');
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('HTTP GitLab requires an exact exception outside loopback', () => {
  const url = new URL('http://gitlab.example');
  expect(allowDestination(url)).toBe(false);
  expect(allowDestination(url, url.origin)).toBe(true);
  expect(allowDestination(new URL('http://gitlab.example:8080'), url.origin)).toBe(false);
  expect(allowDestination(new URL('https://gitlab.example'))).toBe(true);
});

test('Private IPv4 deployment permits matching LAN origin only', () => {
  const origin = 'http://10.0.0.2';
  const policy = accessPolicy('0.0.0.0', 4321, origin + ':80');
  const send = (headers: Record<string, string>) =>
    policy(new Request(origin + '/api/state', { method: 'POST', headers: { host: '10.0.0.2', ...headers } }));
  expect(send({ origin })).toBe(200);
  expect(send({})).toBe(403);
  expect(send({ origin: origin + ':8080' })).toBe(403);
  expect(send({ origin: 'http://gitlab.example' })).toBe(403);
  expect(send({ origin, host: '10.0.0.3' })).toBe(403);
  for (const ip of ['0.0.0.0', '192.0.2.1', '172.32.0.1', '203.0.113.1']) {
    expect(() => accessPolicy('0.0.0.0', 4321, 'http://' + ip)).toThrow();
  }
});
