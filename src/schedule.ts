// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from 'bun:sqlite';

export interface Policy {
  enabled: boolean;
  minutes: number;
  stagger: boolean;
  retries: number;
}
export type Trigger = 'manual' | 'scheduled' | 'retry';
interface Task {
  mirror: number;
  minutes: number | null; // null inherits, zero is manual only
  due: number | null;
  attempt: number;
}
const minute = 60_000;
export const validMinutes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 43200;

export function validPolicy(value: Partial<Policy>): value is Policy {
  return (
    typeof value.enabled === 'boolean' &&
    typeof value.stagger === 'boolean' &&
    validMinutes(value.minutes) &&
    typeof value.retries === 'number' &&
    Number.isInteger(value.retries) &&
    value.retries >= 0 &&
    value.retries <= 5
  );
}

// Stable per-mirror start offsets avoid synchronized bursts after enabling automation.
function deadline(task: Task, policy: Policy, now: number) {
  const interval = (task.minutes ?? policy.minutes) * minute;
  if (!policy.enabled || !interval) return null;
  const fraction = (Math.imul(task.mirror, 2654435761) >>> 0) / 2 ** 32;
  return now + interval + (policy.stagger ? Math.floor(fraction * Math.min(interval / 4, 30 * minute)) : 0);
}

export function scheduleStore(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS automation (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, minutes INTEGER NOT NULL,
      stagger INTEGER NOT NULL, retries INTEGER NOT NULL, revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO automation VALUES(1,0,360,1,3,0);
    CREATE TABLE IF NOT EXISTS schedules (
      mirror INTEGER PRIMARY KEY REFERENCES mirrors(id) ON DELETE CASCADE,
      minutes INTEGER, due INTEGER, attempt INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS schedule_due ON schedules(due,mirror);
    INSERT OR IGNORE INTO schedules(mirror) SELECT id FROM mirrors;
  `);
  if (!db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='trigger_kind'").get())
    db.exec("ALTER TABLE runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'manual'");
  if (!db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='attempt'").get())
    db.exec('ALTER TABLE runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0');

  const tasks = db.query<Task, []>('SELECT * FROM schedules');
  const one = db.query<Task, [number]>('SELECT * FROM schedules WHERE mirror=?');
  function policy() {
    const row = db
      .query<Policy & { revision: number }, []>('SELECT enabled,minutes,stagger,retries,revision FROM automation')
      .get()!;
    return { ...row, enabled: !!row.enabled, stagger: !!row.stagger };
  }
  function reset(task: Task, rule: Policy, now: number) {
    db.run('INSERT OR REPLACE INTO schedules(mirror,minutes,due,attempt) VALUES(?,?,?,0)', [
      task.mirror,
      task.minutes,
      deadline(task, rule, now),
    ]);
  }
  return {
    policy,
    add(id: number, now = Date.now()) {
      reset({ mirror: id, minutes: null, due: null, attempt: 0 }, policy(), now);
    },
    save: db.transaction((rule: Policy, now = Date.now()) => {
      const old = policy();
      db.run('UPDATE automation SET enabled=?, minutes=?, stagger=?, retries=?, revision=revision+1', [
        +rule.enabled,
        rule.minutes,
        +rule.stagger,
        rule.retries,
      ]);
      for (const task of tasks.all()) {
        if (
          old.enabled !== rule.enabled ||
          old.stagger !== rule.stagger ||
          (old.minutes !== rule.minutes && task.minutes === null) ||
          task.attempt > rule.retries
        )
          reset(task, rule, now);
      }
    }),
    override: db.transaction((id: number, minutes: number | null, now = Date.now()) => {
      const task = one.get(id);
      if (!task || task.minutes === minutes) return;
      reset({ ...task, minutes }, policy(), now);
      db.run('UPDATE automation SET revision=revision+1');
    }),
    list: () => new Map(tasks.all().map((t) => [t.mirror, t])),
    due(now: number, limit: number) {
      return db
        .query<Task, [number, number]>('SELECT * FROM schedules WHERE due<=? ORDER BY due,mirror LIMIT ?')
        .all(now, limit);
    },
    // Keep the deadline until completion. After a restart an interrupted job
    // is still due, and multiple missed intervals collapse into a single run.
    complete(run: number, success: boolean, now: number) {
      const row = db
        .query<
          { mirror_id: number; trigger_kind: Trigger; attempt: number },
          [number]
        >('SELECT mirror_id,trigger_kind,attempt FROM runs WHERE id=?')
        .get(run);
      if (!row?.mirror_id) return;
      const task = one.get(row.mirror_id);
      if (!task || task.due === null) return;
      const rule = policy();
      if (row.trigger_kind === 'manual') {
        if (!success || (!task.attempt && task.due > now)) return;
      } else {
        if (task.due > now || task.attempt !== row.attempt) return; // settings changed during a sync
        if (!success && task.attempt < rule.retries) {
          db.run('UPDATE schedules SET due=?,attempt=attempt+1 WHERE mirror=?', [
            now + minute * 2 ** task.attempt,
            task.mirror,
          ]);
          return;
        }
      }
      const interval = (task.minutes ?? rule.minutes) * minute;
      const due = task.attempt ? now + interval : task.due + (Math.floor((now - task.due) / interval) + 1) * interval;
      db.run('UPDATE schedules SET due=?,attempt=0 WHERE mirror=?', [due, task.mirror]);
      if (!success && task.attempt > 0) return 'exhausted';
    },
  };
}
