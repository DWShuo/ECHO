// SPDX-License-Identifier: AGPL-3.0-only
import { openMenu } from './editor.js';

const periods = [
  [15, 'Every 15 minutes'],
  [60, 'Hourly'],
  [360, 'Every 6 hours'],
  [1440, 'Daily'],
  [10080, 'Weekly'],
];
const interval = (n) => periods.find(([minutes]) => minutes === n)?.[1] ?? 'Every ' + n + ' min';
const when = (ms) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const running = (m) => ['queued', 'syncing'].includes(m.status);
export function nextLabel(m, now) {
  const { minutes, due, attempt } = m.schedule;
  if (minutes === 0) return 'Manual only';
  if (!due) return 'Paused';
  if (running(m)) return m.status === 'syncing' ? 'Syncing' : 'Queued';
  return (attempt ? 'Retry ' + attempt + ' · ' : '') + (due <= now ? 'Due now' : when(due));
}
export function nextJob(snapshot) {
  return snapshot.mirrors
    .filter((m) => m.schedule.due && !running(m))
    .sort((a, b) => a.schedule.due - b.schedule.due)[0];
}
export function mountSchedule(root, snapshot, mirror, api, flash, refresh, escape) {
  const policy = snapshot.automation;
  const draft = mirror
    ? { mirror: mirror.id, minutes: mirror.schedule.minutes, revision: policy.revision }
    : { ...policy };
  const options = [
    ...(mirror
      ? [
          [null, 'Inherit · ' + interval(policy.minutes)],
          [0, 'Manual only'],
        ]
      : []),
    ...periods,
    ['custom', 'Custom interval'],
  ];
  let custom = !options.some(([n]) => n === draft.minutes);
  const toggle = (id, label) =>
    `<button id="${id}" class="toggle" role="switch" aria-checked="${draft[id]}">${label} <small>${draft[id] ? 'ON' : 'OFF'}</small></button>`;
  const pick = (id, label, text) =>
    `<div class="gap"><span class="label">${label}</span><button class="pick" id="${id}" aria-label="${label}" aria-expanded="false" aria-controls="menu" aria-haspopup="listbox">${text}</button></div>`;
  root.innerHTML = `<div class="layout">
    <section class="panel"><h2>01 / ${mirror ? 'Mirror override' : 'Global schedule'}</h2>
    <div id="timing"></div>
    <div class="hint gap" id="schedule-message" role="status"></div>
    <div class="actions gap"><a class="button" href="${mirror ? '#schedule' : '#mirrors'}">Cancel</a>
    <button id="save-schedule" class="primary">Save schedule</button></div></section>
    <aside><section class="panel" id="schedule-status"></section></aside></div>
    <section class="panel gap"><h2>03 / Mirror schedules</h2>
    <input id="find-schedule" aria-label="Find a mirror" placeholder="Find a mirror" autocomplete="off">
    <div id="schedule-list"></div></section>`;
  const get = (id) => root.querySelector('#' + id);
  const save = get('save-schedule');
  const retries = Array.from({ length: 6 }, (_, i) => [i, i ? i + ' retr' + (i === 1 ? 'y' : 'ies') : 'Off']);
  function draw(focus) {
    get('timing').innerHTML =
      (mirror ? `<div class="gold">${escape(mirror.project)}</div>` : toggle('enabled', 'Automatic sync')) +
      pick('cadence', 'Sync interval', custom ? 'Custom interval' : options.find(([n]) => n === draft.minutes)[1]) +
      (custom
        ? `<label class="gap">Minutes · 1 to 43200<input id="minutes" inputmode="numeric" value="${draft.minutes || ''}"></label>`
        : '') +
      (mirror
        ? `<p class="note gap">${policy.enabled ? 'Manual only excludes this mirror from automation.' : 'Automation is paused globally. Your preference will apply when enabled.'} Manual sync is always available.</p>`
        : '<div class="gap">' +
          toggle('stagger', 'Stagger start times') +
          '</div>' +
          '<div class="hint">Spread first runs over up to 25% of the interval, capped at 30 minutes.</div>' +
          pick('retries', 'Retry failed automatic syncs', retries[draft.retries][1]) +
          '<div class="hint">' +
          (draft.retries
            ? 'Retry after ' + [1, 2, 4, 8, 16].slice(0, draft.retries).join(', ') + ' min.'
            : 'Failures wait for the next regular sync.') +
          '</div>' +
          '<p class="note gap">Enabling automation starts the first timer. Pausing lets active jobs finish. Syncs can overwrite or remove tracked branches and tags.</p>');
    if (focus) get(focus)?.focus({ preventScroll: true });
    validate();
  }
  function validate() {
    const valid = !custom || (Number.isInteger(draft.minutes) && draft.minutes >= 1 && draft.minutes <= 43200);
    save.disabled = !valid;
    get('schedule-message').textContent = !valid
      ? 'Enter a whole number from 1 to 43200.'
      : !mirror && draft.enabled !== policy.enabled
        ? draft.enabled
          ? 'Save to start automatic syncs.'
          : 'Save to pause all automatic syncs.'
        : '';
  }
  get('timing').oninput = (e) => {
    if (e.target.id === 'minutes') {
      draft.minutes = /^\d+$/.test(e.target.value) ? Number(e.target.value) : NaN;
      validate();
    }
  };
  get('timing').onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const id = button.id;
    if (id === 'enabled' || id === 'stagger') {
      draft[id] = !draft[id];
      draw(id);
      return;
    }
    const items = id === 'cadence' ? options : retries;
    openMenu(button, items, id === 'cadence' ? (custom ? 'custom' : draft.minutes) : draft.retries, (i) => {
      const value = items[i][0];
      if (id === 'cadence') {
        custom = value === 'custom';
        draft.minutes = custom ? draft.minutes || policy.minutes : value;
      } else draft.retries = value;
      draw(custom && id === 'cadence' ? 'minutes' : id);
    });
  };
  save.onclick = async () => {
    save.disabled = true;
    get('timing').inert = true;
    try {
      await api('/schedule', 'POST', draft);
      if (!root.isConnected) return;
      flash('Schedule saved.');
      await refresh();
    } catch (e) {
      get('timing').inert = false;
      get('schedule-message').textContent = e.message;
      save.disabled = false;
    }
  };
  function list() {
    const term = get('find-schedule').value.toLowerCase();
    get('schedule-list').innerHTML =
      snapshot.mirrors
        .filter((m) => (m.project + ' ' + m.source).toLowerCase().includes(term))
        .sort((a, b) => (a.schedule.due ?? Infinity) - (b.schedule.due ?? Infinity) || a.id - b.id)
        .map(
          (m) => `<a href="#schedule/${m.id}" class="schedule-row" ${m.id === mirror?.id ? 'aria-current="page"' : ''}>
        <span>${escape(m.project)}</span><small>${m.schedule.minutes === null ? 'Inherit · ' + interval(snapshot.automation.minutes) : m.schedule.minutes ? interval(m.schedule.minutes) : 'Manual only'}</small>
        <span>${m.schedule.minutes === 0 ? '—' : nextLabel(m, snapshot.now)}</span><span class="gold">Edit →</span></a>`,
        )
        .join('') ||
      '<p class="muted">' +
        (snapshot.mirrors.length ? 'No matches.' : 'Add your first mirror to schedule it.') +
        '</p>';
  }
  root.update = (next) => {
    snapshot = next;
    const { mirrors, automation, now } = next;
    const job = nextJob(next);
    const selected = mirror && mirrors.find((m) => m.id === mirror.id);
    const rows = mirror
      ? [
          ['Global interval', interval(automation.minutes)],
          ['Last sync', selected?.started_at ? when(selected.started_at) : '—'],
          ['Next sync', selected ? nextLabel(selected, now) : 'Removed'],
        ]
      : [
          ['Next sync', job ? nextLabel(job, now) : '—'],
          ['Scheduled', mirrors.filter((m) => m.schedule.due).length],
          ['Manual only', mirrors.filter((m) => m.schedule.minutes === 0).length],
          [
            'Waiting',
            mirrors.filter((m) => m.status === 'queued' || (!running(m) && m.schedule.due && m.schedule.due <= now))
              .length,
          ],
          ['Retrying', mirrors.filter((m) => m.schedule.attempt).length],
          ['Worker limit', automation.workers],
        ];
    get('schedule-status').innerHTML =
      `<h2>02 / Automation <span class="${automation.enabled ? 'green' : 'muted'}">● ${automation.enabled ? 'Active' : 'Paused'}</span></h2>
      <dl class="properties">${rows.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + escape(v) + '</dd></div>').join('')}</dl>
      <div class="hint">Saved settings · Times shown in your local time zone.</div>
      ${mirror ? '<a class="button gap" href="#detail/' + mirror.id + '">Open inspector →</a>' : ''}`;
    list();
  };
  get('find-schedule').oninput = list;
  draw();
  root.update(snapshot);
}
