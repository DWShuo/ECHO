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
    return ages.map(age => ({ mirror: { id, source, project }, age }));
  });
  const now = Date.now();
  for (const { mirror, age } of history.sort((a, b) => b.age - a.age)) {
    const start = now - age * 60000;
    const run = state.queue(mirror, new Date(start).toISOString());
    const failed = age === 3 || age === 740;
    state.stage(run, age === 740 ? syncStages[0] : syncStages[2]);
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
