import { expect, test } from 'bun:test';
import { WorkerPool, workerCount } from '../src/workers';
import { preferSeed, rebuildMode } from '../src/mirror';

test('rebuild selection prefers known local destinations for public sources', () => {
  for (const host of ['192.168.1.5', 'gitlab.home.arpa', 'gitlab.lan', 'localhost']) {
    expect(preferSeed('auto', 'https://' + host, 'https://github.com')).toBe(true);
  }
  expect(preferSeed('auto', 'https://gitlab.com', 'https://github.com')).toBe(false);
  expect(preferSeed('auto', 'https://gitlab.lan', 'https://forge.lan')).toBe(false);
  expect(preferSeed('gitlab', 'https://gitlab.com', 'https://forge.lan')).toBe(true);
  expect(preferSeed('upstream', 'https://gitlab.lan', 'https://github.com')).toBe(false);
  expect(() => rebuildMode('invalid')).toThrow();
});

test('worker bounds and failure isolation', async () => {
  for (const invalid of ['0','-1','1.5','33','4x']) expect(() => workerCount(invalid)).toThrow();
  for (const count of [1, 2, 3]) {
    const pool = new WorkerPool(workerCount(String(count)));
    let active = 0, peak = 0;
    const results = await Promise.allSettled(Array.from({length: 10}, (_, i) => pool.run(async () => {
      peak = Math.max(peak, ++active);
      await Bun.sleep(2);
      active--;
      if (i === 1) throw new Error('fixture failure');
    })));
    expect(peak).toBe(count);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(9);
  }
});
