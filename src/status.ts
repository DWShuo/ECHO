import type { Database } from 'bun:sqlite';


const messages = {
  'mirror.sync.failed': 'Synchronization failed',
  'mirror.source.unavailable': 'Could not reach the source repository',
  'mirror.retry.exhausted': 'Synchronization retries exhausted',
  'gitlab.unavailable': 'GitLab is unavailable',
  'authentication.failed': 'GitLab rejected the access token',
  'storage.low': 'Less than 10% of disk space available',
  'storage.critical': 'Less than 5% of disk space available',
};
type Code = keyof typeof messages;
type Alert = { code: Code; severity: 'warning' | 'critical'; repository: string | null; message: string; timestamp: string };
function alert(code: Code, timestamp: string, repository: string | null = null): Alert {
  const critical = ['mirror.retry.exhausted','gitlab.unavailable','authentication.failed','storage.critical'].includes(code);
  return { code, severity: critical ? 'critical' : 'warning', repository, message: messages[code], timestamp };
}
type Disk = { blocks: number; bfree: number; bavail: number; bsize: number };
type Health = { key: string; code: Code; since: string };
type Failure = { project: string; since: string; outcome: string; stage: string; error: string };

export function statusStore(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS health_alerts (key TEXT PRIMARY KEY, code TEXT NOT NULL, since TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS completed_runs ON runs(finished_at) WHERE finished_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS successful_runs ON runs(finished_at) WHERE status='synced';
    CREATE INDEX IF NOT EXISTS active_runs ON runs(mirror_id,status) WHERE status IN ('queued','syncing');
    CREATE INDEX IF NOT EXISTS mirror_success ON runs(mirror_id,project,id) WHERE status='synced';
  `);
  if (!db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='outcome'").get()) {
    db.transaction(() => {
      db.exec(`ALTER TABLE runs ADD COLUMN outcome TEXT;
        UPDATE runs SET outcome='retried' WHERE status='failed' AND id IN (
          SELECT (SELECT MAX(p.id) FROM runs p WHERE p.mirror_id=r.mirror_id AND p.id<r.id
            AND p.trigger_kind!='manual' AND p.project=r.project)
          FROM runs r WHERE trigger_kind='retry'
        )`);
    })();
  }
  // A retry replaces the preceding failed attempt in the rate, but keeps its Activity entry.
  const supersede = db.query(`UPDATE runs SET outcome='retried' WHERE id=(
    SELECT id FROM runs WHERE mirror_id=? AND project=? AND trigger_kind!='manual' AND status='failed'
    ORDER BY id DESC LIMIT 1)`);
  const latest = `FROM mirrors m LEFT JOIN runs r ON r.id=(
    SELECT id FROM runs WHERE mirror_id=m.id AND project=m.project AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1)`;
  const counts = db.query<{total:number;synced:number;failed:number},[]>(`
    SELECT count(*) total, count(*) FILTER(WHERE r.status='synced') synced,
    count(*) FILTER(WHERE r.status='failed') failed ${latest}`);
  const failures = db.query<Failure,[]>(`
    SELECT m.project,r.outcome,r.stage,r.error,
      (SELECT finished_at FROM runs WHERE mirror_id=m.id AND project=m.project AND status='failed'
        AND id>coalesce((SELECT max(id) FROM runs WHERE mirror_id=m.id AND project=m.project AND status='synced'),0)
        ORDER BY id LIMIT 1) since
    ${latest} WHERE r.status='failed' ORDER BY m.id`);
  const activity = db.query<{running:number;queued:number},[]>(`
    SELECT count(*) FILTER(WHERE status='syncing') running, count(*) FILTER(WHERE status='queued') queued
    FROM runs WHERE status IN ('queued','syncing')`);
  // While waiting for the next retry, the failed attempt is still the latest scheduled run.
  const rate = db.query<{rate:number|null},[string,string]>(`
    SELECT round(100*avg(status='synced'),2) rate FROM runs
    WHERE finished_at BETWEEN ? AND ? AND outcome IS NOT 'retried'
    AND NOT (status='failed' AND trigger_kind!='manual' AND EXISTS (
      SELECT 1 FROM schedules s WHERE s.mirror=runs.mirror_id AND s.attempt=runs.attempt+1
      AND runs.id=(SELECT max(id) FROM runs p WHERE p.mirror_id=s.mirror AND p.trigger_kind!='manual' AND p.finished_at IS NOT NULL)
    ))`);
  const timing = db.query<{last_success_at:string|null;due:number|null;enabled:number},[]>(`
    SELECT (SELECT max(finished_at) FROM runs WHERE status='synced') last_success_at,
      (SELECT min(due) FROM schedules s WHERE NOT EXISTS
        (SELECT 1 FROM runs WHERE status IN ('queued','syncing') AND mirror_id=s.mirror)) due,
      enabled FROM automation`);
  let checked = 0;
  let diskChecked = 0;
  let disk: Disk | null = null;
  function record(key: string, code: Code | null, now: number) {
    if (!code) db.run('DELETE FROM health_alerts WHERE key=?',[key]);
    else db.run(`INSERT INTO health_alerts VALUES(?,?,?) ON CONFLICT(key)
      DO UPDATE SET code=excluded.code WHERE code!=excluded.code`,[key,code,new Date(now).toISOString()]);
  }
  return {
    supersede: (mirror:number, project:string) => supersede.run(mirror,project),
    gitlab(code: 'gitlab.unavailable' | 'authentication.failed' | null, now=Date.now()) {
      checked = now;
      record('gitlab',code,now);
    },
    filesystem(value: Disk, now=Date.now()) {
      if (!value.blocks) return;
      disk = value;
      diskChecked = now;
      const free = value.bavail/value.blocks;
      record('storage',free < .05 ? 'storage.critical' : free < .1 ? 'storage.low' : null,now);
    },
    snapshot(now=Date.now()) {
      const updated_at = new Date(now).toISOString();
      const mirrors = counts.get()!;
      const alerts = db.query<Health,[]>('SELECT * FROM health_alerts').all().map(a=>alert(a.code,a.since));
      const gitlab_connected = !checked || now-checked>120000 ? null :
        !alerts.some(a=>a.code==='gitlab.unavailable'||a.code==='authentication.failed');
      if (mirrors.failed) for (const f of failures.all()) {
        const source = ['Check source','Fetch source','Rebuild from source'].includes(f.stage) &&
          /could not resolve|failed to connect|unable to access|timed out|repository .*not found/i.test(f.error);
        const code = f.outcome==='exhausted' ? 'mirror.retry.exhausted' :
          source ? 'mirror.source.unavailable' : 'mirror.sync.failed';
        alerts.push(alert(code,f.since,f.project));
      }
      const jobs = activity.get()!;
      const {last_success_at,due,enabled} = timing.get()!;
      const status = alerts.some(a=>a.severity==='critical') ? 'critical' : alerts.length ? 'degraded' :
        jobs.running || jobs.queued ? 'syncing' : enabled ? 'healthy' : 'disabled';
      const fs = now-diskChecked<=120000 ? disk : null;
      return {
        version:'1.0', updated_at, status, gitlab_connected, mirrors,
        sync: { ...jobs, success_rate_24h:rate.get(new Date(now-86400000).toISOString(),updated_at)!.rate,
          last_success_at, next_sync_at:enabled && due!==null ? new Date(due).toISOString() : null,
          scheduler_enabled:!!enabled },
        storage:{ used_bytes:fs ? (fs.blocks-fs.bfree)*fs.bsize : null, total_bytes:fs ? fs.blocks*fs.bsize : null },
        alerts,
      };
    },
  };
}
