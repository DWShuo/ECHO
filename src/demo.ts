import { sample } from './editor';
import { cacheKey } from './cache';
import { day, type Usage } from './storage';
import { syncStages } from './mirror';
import { openState } from './state';

export function demoState() {
  const state = openState(null);
  const url = 'https://gitlab.home.example';
  state.saveDestination({ url, account: 'mirror-bot', token: 'demo-only' });
  const repos: [string, number[]][] = [
    ['github.com/rivermill/atlas', [1300, 940, 580, 220, 12]],
    ['forge.example/cedar/relay', [1140, 650, 170, 3]],
    ['gitlab.com/cinder/signal', [1260, 900, 540, 180]],
    ['github.com/fieldnotes/parcel', [1340, 740, 140]],
    ['github.com/northstar/orbit', [1320, 830, 340, 48]],
    ['codeberg.org/basalt/core', [1230, 870, 510, 150, 25]],
  ];
  const history = repos.flatMap(([path, ages]) => {
    const source = 'https://' + path + '.git';
    const project = 'upstream/' + path.split('/').pop();
    const id = state.addMirror({ source, project });
    state.record(id,{projectId:id,refs:[...sample().refs]},'private');
    return ages.map(age => ({ mirror: { id, source, project }, age }));
  });
  const now = Date.now();
  for (const { mirror, age } of history.sort((a, b) => b.age - a.age)) {
    const start = now - age * 60000;
    const run = state.queue(mirror, new Date(start).toISOString());
    const failed = age === 3 || age === 740;
    for (const stage of age === 740 ? syncStages.slice(0, 1) : syncStages) state.stage(run, stage);
    state.finish(run, failed
      ? { error: age === 3 ? 'Push rejected by a branch rule.' : 'Source timed out during fetch.' }
      : { projectUrl: url + '/' + mirror.project, output: 'Demo · Updated main and release tags.' },
      new Date(start + (4 + mirror.id) * 1000).toISOString());
  }
  return state;
}

export async function simulateSync(onStage: (stage: string) => void) {
  for (const stage of syncStages) {
    onStage(stage);
    await Bun.sleep(1600);
  }
  return { projectUrl: '', pushOutput: 'Demo · Sync completed locally. No remote changes.' };
}


export function demoInventory(state: ReturnType<typeof openState>) {
  const map = new Map<string, Usage>();
  const now = Date.now();
  const base = state.publicDestination()!.url;
  const mirrors = state.mirrors();
  const usage = [7.3, 8.4, 11.5, 10.4, 12.8, 14.2, 11.1, 11.8, 12.4];
  usage.forEach((gb, i) => state.storage.record(gb * 1e9, (gb - (usage[i-1] ?? gb)) * 1e9,
    i === 0 ? 'Baseline' : i === 6 ? 'Expired' : i === 3 ? 'Updated' : 'Cached', mirrors[[0,1,2,3,4,0,5,1,4][i]], now - (8-i)*.86*day - 3600000));
  mirrors.forEach((m,i) => {
    const bytes = [5.2,3.1,2.4,1.1,.6,0][i] * 1e9;
    const changed = now - [12,60,180,360,12960,48960][i]*60000;
    state.storage.observe(m.id, 'first', changed-1);
    state.storage.observe(m.id, 'second', changed);
    if (bytes) map.set(cacheKey(base,m.project), {bytes,changed});
    for (const run of state.runs(m.id).filter(r=>r.status==='synced')) {
      const strategy = run.id % 9 === 0 ? 'gitlab' : 'incremental';
      state.storage.transfer(run.id, {strategy,source:18e6,read:strategy==='gitlab'?bytes:0,write:18e6}, Date.parse(run.finished_at!));
    }
  });
  return map;
}
