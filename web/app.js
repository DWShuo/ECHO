import {mountSchedule, nextLabel, nextJob} from './schedule.js';
import { mount, resetEditor, openMenu } from './editor.js';
const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#confirm');
const legacyStages = ['Fetch source', 'Find GitLab project', 'Push branches and tags'];
const states = { queued: 'Queued', syncing: 'Syncing', synced: 'Synced', failed: 'Failed', pending: 'Ready' };
const filters = {
  storage: { search:'', status:'', order:'desc' },
  mirrors: { search: '', source: '', status: '' },
  detail: { search: '' },
  activity: { search: '', status: '' },
};
let snapshot = { destination: null, mirrors: [] };
let runs = [];
let moreRuns = false;
let offset = 0;
let selectedRun = null;
let pending = false;
let loadVersion = 0;
let lastRefresh = 0;
let offline = false;
let noticeTimer;

const e = (value = '') => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const active = (item) => item?.status === 'queued' || item?.status === 'syncing';
const time = (value) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
const fullTime = (value) => new Date(value).toLocaleString();
const repoName = (url) => new URL(url).pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
const hostname = (url) => new URL(url).host;
const provider = (url) => ({ 'github.com': 'GitHub', 'gitlab.com': 'GitLab.com', 'codeberg.org': 'Forgejo · Codeberg' })[hostname(url)] ?? hostname(url);
const stamp = (value) => value ? `<time datetime="${e(value)}" title="${e(fullTime(value))}">${e(time(value))}</time>` : '—';

function route() {
  const [view, raw] = location.hash.slice(1).split('/');
  return { view: ['mirrors', 'detail', 'add', 'edit', 'activity', 'storage', 'schedule', 'destination', 'help', 'admin'].includes(view) ? view : 'mirrors', id: Number(raw) };
}

function flash(message, error = false) {
  clearTimeout(noticeTimer);
  notice.hidden = false;
  notice.classList.toggle('error', error);
  notice.textContent = message;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 10_000 : 4200);
}

async function api(path, method = 'GET', data, signal) {
  const response = await fetch(`/api${path}`, {
    method, signal,
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const payload = await response.json();
  if (response.status === 401 && typeof payload.setup === 'boolean') {
    if (!app.querySelector('.credentials') || snapshot.admin) showAccess(payload.setup);
    throw new Error('Sign in to continue.');
  }
  if (!response.ok) throw new Error(payload.error ?? 'Request failed.');
  return payload;
}

function pill(status) {
  const level = states[status] ? status : 'pending';
  return `<span class="status ${level}">${states[level]}</span>`;
}

function linkToProject(project) {
  if (!snapshot.destination) return '';
  return `${snapshot.destination.url}/${project.split('/').map(encodeURIComponent).join('/')}`;
}

function button(label, action, { primary = false, disabled = false, id } = {}) {
  return `<button ${primary ? 'class="primary"' : ''} data-action="${action}" ${id === undefined ? '' : `data-id="${id}"`} ${disabled ? 'disabled' : ''}>${e(label)}</button>`;
}

function search(placeholder, value) {
  return `<input type="search" data-filter="search" aria-label="${placeholder}" placeholder="${placeholder}" value="${e(value)}">`;
}

function selectFilter(name, label, items, value) {
  return `<button class="filter-select" aria-label="${label}" data-filter="${name}" aria-haspopup="listbox" aria-expanded="false" aria-controls="menu" value="${e(value)}" data-items="${e(JSON.stringify(items))}">${e((items.find(([k])=>k===value)||items[0])[1])}</button>`;
}

let selectedMirror = null;
const tape = '<i class="art tape" aria-hidden="true"></i>';
const serial = id => 'D-' + String(id).padStart(3, '0');
const cartridge = (id, large = false) => id
  ? `<i class="art custom ${large ? 'big' : 'cart'}" data-id="${serial(id)}" title="${serial(id)}" aria-hidden="true"></i>` : tape;
const sourceName = m => `<span title="${e(m.source)}"><span class="gold">${e(provider(m.source))}</span> ${e(repoName(m.source))}</span>`;
function header(title, actions = '', subtitle = '') {
  return `<div class="title page-head"><h1>${title}</h1>${subtitle ? `<span class="caps">${subtitle}</span>` : ''}<div class="end">${actions}</div></div>`;
}
function keys(items) {
  return '<footer>' + items.map(([label, target, id, disabled], i) => {
    const text = `<kbd>F${i+1}</kbd>${e(label)}`;
    if (target.startsWith('#') && !disabled) return `<a href="${target}">${text}</a>`;
    return `<button data-action="${target}" data-id="${id ?? ''}" ${disabled ? 'disabled' : ''}>${text}</button>`;
  }).join('') + '</footer>';
}
const commands = [['Add mirror','#add'],['Sync all','sync-all'],['Activity','#activity'],['Storage','#storage'],['Schedule','#schedule'],['Destination','#destination'],['Help','#help']];
function timeline(m) {
  const marks = m.history.map(run => {
    const x = 2 + 96 * Math.min(1, Math.max(0, 1 - (snapshot.now - Date.parse(run.started_at)) / 86400000));
    const title = `<title>${e(fullTime(run.started_at))} · ${states[run.status]}</title>`;
    return run.status === 'failed'
      ? `<text x="${x}%" y="16" text-anchor="middle" fill="#ff7241" font-size="23">${title}×</text>`
      : `<rect x="${x}%" y="5" width="10" height="10" transform="translate(-5)" fill="${active(run) ? '#ffb329' : '#a5df99'}">${title}</rect>`;
  });
  return `<div class="rail"><svg width="100%" height="20" role="img" aria-label="${marks.length} recent runs">${marks.join('')}</svg></div>`;
}
function syncButton(m, compact = false) {
  const label = active(m) ? states[m.status] : m.status === 'failed' ? (compact ? 'Retry' : 'Retry sync') : (compact ? 'Sync' : 'Sync now');
  return button(compact ? '[ '+label+' ]' : label, 'sync', { id:m.id, primary:!compact, disabled:active(m) });
}
function syncSummary(output) {
  const first = output?.split('\n')[0];
  return ['Visibility updated.', 'Already up to date.', 'Initial synchronization.', 'Changes synchronized.', 'Default branch updated.'].includes(first)
    ? first : 'Sync complete.';
}
function scopeLabel(m,detail=false) {
  const s=m.settings;
  const branches=s.mode==='selected'?(detail?s.branches.join(', ')+' · default '+s.defaultBranch:s.branches.length+' selected'):s.mode==='all'?'All branches':'Default branch';
  return e(branches+' · '+(s.tags?'Tags on':'Tags off')+' · '+(m.visibility||'Requested '+s.visibility));
}
function summary(m) {
  const log = m.started_at ? `${stamp(m.started_at)} Sync started<br>
    ${e(m.stage || states[m.status])}<br>
    ${m.finished_at ? stamp(m.finished_at) : ''} <span class="${m.error ? 'red' : active(m) ? 'gold' : 'green'}">${e(m.error || (active(m) ? states[m.status] : syncSummary(m.result)))}</span>` : 'Ready for the first sync.';
  return `<section class="summary panel ${activityClass(m)}"><div><a class="flex" href="#detail/${m.id}">
    ${cartridge(m.id,true)}<div class="ident"><div class="flex"><span class="gold">${e(provider(m.source))}</span><span class="end">${pill(m.status)}</span></div>
    <div class="name">${e(repoName(m.source))}</div>→ ${e(m.project)}<br><small>${scopeLabel(m)}</small></div></a></div>
    <div class="log">${log}</div>${syncButton(m)}</section>`;
}
const transferStages = new Set(['Fetch source', 'Push branches and tags', 'Rebuild from GitLab', 'Rebuild from source']);
function activityClass(m) {
  if (offline || m.status !== 'syncing') return '';
  if (transferStages.has(m.stage)) return 'transferring disk-active';
  return m.stage === 'Recover cache' ? 'disk-active' : '';
}

function statusStrip() {
  const { mirrors, cache } = snapshot;
  const counts = { synced: 0, failed: 0, syncing: 0, queued: 0, pending: 0 };
  for (const m of mirrors) counts[m.status || 'pending']++;
  const totals = Object.entries(counts)
    .filter(([status,n]) => n || status === 'synced' || status === 'failed')
    .map(([status,n]) => `<span class="${n ? status : 'muted'}">${n} ${states[status]}</span>`).join('');
  const upcoming=nextJob(snapshot);
  return `<div class="system-strip" aria-label="Mirror status">
    <span class="availability${offline ? ' offline' : ''}">ECHO ${offline ? 'offline' : 'online'}</span>
    <span>${mirrors.length} mirror${mirrors.length === 1 ? '' : 's'}</span>${totals}
    <a href="#schedule">${snapshot.automation.enabled?(upcoming?'Next · '+nextLabel(upcoming,snapshot.now):'Automation active'):'Automation paused'}</a>
    <a href="#storage">Cache ${bytes(cache.used)} / ${cache.limit === null ? 'Unlimited' : bytes(cache.limit)}</a>
  </div>`;
}

function mirrorsView() {
  if (!snapshot.mirrors.length) return `<section class="center panel"><h2>Mirrors / 00</h2>
    <div class="flow">${tape}<div class="wire"></div><span class="green">Connected</span></div>
    <div class="page-head"><h1>Add your first mirror</h1><p>No repositories are mirrored yet. Choose a public repository and a project path on ${e(hostname(snapshot.destination.url))}.</p>
    <a class="button primary" href="#add">Add mirror</a></div></section>` + keys([['Help','#help'],['Add mirror','#add'],['Destination','#destination']]);
  const f = filters.mirrors;
  const hosts = [...new Set(snapshot.mirrors.map(m => provider(m.source)))].sort();
  if (!hosts.includes(f.source)) f.source = '';
  const items = snapshot.mirrors.filter(m =>
    (!f.source || provider(m.source) === f.source) && (!f.status || (m.status ?? 'pending') === f.status) &&
    [repoName(m.source), m.project, provider(m.source), serial(m.id)].join(' ').toLowerCase().includes(f.search.toLowerCase()));
  const chosen = items.find(m => m.id === selectedMirror) ?? items.find(m => m.status === 'failed') ?? items[0];
  selectedMirror = chosen?.id;
  const suggestions = f.search.trim() ? commands.filter(([label]) => label.toLowerCase().startsWith(f.search.trim().toLowerCase())) : [];
  const tools = `<div class="tools"><div class="search">${search('Find mirror or command',f.search)}</div>
    ${selectFilter('source','Filter by source',[['','All sources'],...hosts.map(h=>[h,h])],f.source)}
    ${selectFilter('status','Filter by status',[['','All statuses'],...Object.entries(states)],f.status)}</div>` +
    (suggestions.length ? '<div class="commands">'+suggestions.map(([label,target])=>target.startsWith('#') ? `<a class="button" href="${target}">${label}</a>` : button(label,target)).join('')+'</div>' : '');
  const table = !chosen ? `<p class="panel">No matches. ${button('Clear filters','clear')}</p>` :
    `<div id="table"><div class="row head"><span></span><span class="caps">Source repository</span><span class="caps">GitLab project</span>
    <div class="scale"><span class="caps" title="Up to 64 recent runs per mapping">Sync history</span><div><span>−24h</span><span>−18h</span><span>−12h</span><span>−6h</span><span>Now</span></div></div>
    <span class="caps">Status</span></div>` + items.map(m => `<div data-pick="${m.id}" class="row ${activityClass(m)} ${m===chosen?'selected':''}">
    ${cartridge(m.id)}${sourceName(m)}<a href="#detail/${m.id}" title="Inspect ${e(m.project)}">${e(m.project)}</a>
    ${timeline(m)}${pill(m.status)}<div class="act">${syncButton(m,true)}</div></div>`).join('')+'</div>'+summary(chosen);
  return statusStrip() + tools + table + keys([['Help','#help'],['Add mirror','#add'],['Inspect','#detail/'+selectedMirror,null,!chosen],
    [chosen?.status==='failed'?'Retry':'Sync','sync',selectedMirror,!chosen||active(chosen)],['Sync all','sync-all',null,snapshot.mirrors.every(active)]]);
}

let storage, storageId = null;
const strategyLabel = key => ({
  upstream:'Upstream fetch', gitlab:'GitLab rebuild', incremental:'Incremental',
  unchanged:'Already up to date', default:'Default branch only',
})[key] ?? '—';
function bytes(n) {
  if (n == null) return '—';
  const unit = Math.min(5, Math.floor(Math.log10(Math.max(n,1))/3));
  return Number((n / 1000**unit).toFixed(1)) + ' ' + ['B','KB','MB','GB','TB','PB'][unit];
}
function elapsed(ms) {
  return ms >= 86400000 ? Math.floor(ms/86400000)+' d' : ms >= 3600000 ? Math.floor(ms/3600000)+' h'
    : ms >= 60000 ? Math.floor(ms/60000)+' min' : Math.max(0,ms/1000).toFixed(1)+' s';
}
function runStats(run) {
  if (!run.finished_at) return '';
  const info = [['Queue to finish', elapsed(Date.parse(run.finished_at)-Date.parse(run.started_at))]];
  if (run.strategy) {
    info.push(['Strategy', strategyLabel(run.strategy)]);
    if (['incremental','gitlab','upstream'].includes(run.strategy)) {
      info.push(['Cache',run.strategy==='incremental'?'Hit':'Miss'],['Upstream read',bytes(run.upstream_bytes)],
        ['GitLab read',bytes(run.read_bytes)],['GitLab write',bytes(run.write_bytes)]);
    }
  }
  return properties(info)+(info.length>2?'<small>Git pack estimates. A dash means Git reported no size.</small>':'');
}
function ageLabel() {
  if (storage.age === null) return 'Unlimited';
  return storage.age % 86400000 === 0 ? storage.age/86400000+' days' : elapsed(storage.age);
}
function storageSettings() {
  return properties([['Size limit',storage.limit===null?'Unlimited':bytes(storage.limit)],
    ['Retention',ageLabel()],
    ['Rebuild',storage.mode],['Workers',storage.workers]]);
}
function storageMetrics() {
  const {used,limit,items,free,stats} = storage;
  const pct = limit ? Math.min(100, used/limit*100) : 0;
  const metrics = [
    ['Cached',items.filter(r=>r.bytes).length+' / '+items.length,'mirrors'],
    ['Disk free',bytes(free),'cache disk'],
    ['Hit rate',stats.attempts?Math.round(100*stats.hits/stats.attempts)+'%':'—','last 7 days'],
  ];
  return `<section class="panel metrics"><div><div class="caps">Repository cache</div>
    <div class="between"><span class="bigval">${bytes(used)} <small>/ ${limit===null?'Unlimited':bytes(limit)}</small></span>
    <span class="gold pct">${limit?Math.round(pct)+'%':''}</span></div>
    <div class="meter"><svg width="100%" height="100%" aria-hidden="true"><rect width="${pct}%" height="100%" fill="#ffb329"/></svg></div>
    <small>${limit===null?'No size limit':!limit||!storage.age?'Retention disabled':bytes(Math.max(0,limit-used))+' remaining'}</small></div>
    ${metrics.map(([key,n,note])=>`<div><div class="caps">${key}</div><span class="num">${n}</span><small>${note}</small></div>`).join('')}</section>`;
}
function cacheDetail(m, inline) {
  const fields = [['Last source change',m.changed ? elapsed(storage.now-m.changed)+' ago':'—'],
    ['Last transfer',strategyLabel(m.strategy)],['Retention',ageLabel()]];
  const actions = `<div class="buttons"><a class="button outline" href="#detail/${m.id}">View mirror</a>
    ${m.bytes?button('Clear '+bytes(m.bytes),'clear-one',{id:m.id,primary:true,disabled:snapshot.mirrors.some(active)}):''}</div>`;
  if (inline) return '<div class="inline">'+properties(fields)+actions+'</div>';
  return `<h2>Cache inspector <span class="muted">${serial(m.id)}</span></h2>
    <div class="flex">${cartridge(m.id,true)}<div class="ident">
    <div class="between"><span class="gold">${e(provider(m.source))}</span>
    <span class="status ${m.bytes?'Synced':'empty'}"><span>${m.bytes?'Cached':'Uncached'}</span></span></div>
    <div class="name">${e(repoName(m.source))}</div><small>→ ${e(m.project)}</small></div></div>
    ${properties([['Local cache',bytes(m.bytes)],...fields])}
    <p class="muted">${m.bytes?'Clearing this copy keeps the GitLab project and sync history.':'No local copy. ECHO can fetch it when the source changes.'}</p>${actions}`;
}
function cacheList() {
  const f = filters.storage;
  const sizes = new Map(storage.items.map(m=>[m.id,m]));
  const list = snapshot.mirrors.map(m=>({...m,bytes:0,...sizes.get(m.id)})).filter(m=>
    (m.source+' '+m.project).toLowerCase().includes(f.search.toLowerCase()) &&
    (!f.status || (f.status==='cached')===Boolean(m.bytes)));
  list.sort((a,b)=>f.order==='name'?repoName(a.source).localeCompare(repoName(b.source)):
    f.order==='asc'?a.bytes-b.bytes:b.bytes-a.bytes);
  const current = list.find(m=>m.id===storageId) ?? list[0];
  storageId = current?.id;
  const max = storage.items.reduce((n,m)=>Math.max(n,m.bytes),1);
  const rows = list.map(m=>`<button data-action="storage-pick" data-pick="${m.id}" data-id="${m.id}"
    class="line ${m===current?'selected':''}" aria-pressed="${m===current}">
    ${cartridge(m.id)}<span>${e(repoName(m.source))}<small>${e(provider(m.source))}</small></span>
    <span class="bar"><span>${bytes(m.bytes)}</span><svg width="100%" height="8" aria-hidden="true"><rect width="${100*m.bytes/max}%" height="8" fill="#e8a44a"/></svg></span>
    </button>${m===current?cacheDetail(m,true):''}`).join('');
  return `<div class="bay"><section class="panel"><div class="tools"><div class="search">${search('Find a repository',f.search)}</div>
    ${selectFilter('status','Cache state',[['','All mirrors'],['cached','Cached'],['uncached','Uncached']],f.status)}
    ${selectFilter('order','Sort by',[['desc','Size ↓'],['asc','Size ↑'],['name','Name']],f.order)}</div>
    <div id="table">${rows || '<p class="note">No matching repositories.</p>'}</div></section>
    <section class="panel" id="inspector">${current?cacheDetail(current,false):'Select a repository to inspect its cache.'}</section></div>`;
}
function usageChart() {
  const {now,limit,samples} = storage;
  const day=86400000, start=now-7*day;
  const max=samples.reduce((n,s)=>Math.max(n,s.total),limit||1e6);
  const y=n=>200-200*n/max;
  const path=samples.map(({at,total},i)=>{
    const x=Math.max(0,600*(at-start)/(7*day));
    return i ? 'H'+x+' V'+y(total) : 'M'+x+' '+y(total);
  }).join(' ')+' H600';
  return `<div class="graph">${[0,1,2,3,4].map(i=>`<span class="tick">${bytes(max*(1-i/4))}</span>`).join('')}
    <svg role="img" aria-label="Retained cache over seven days, currently ${bytes(storage.used)}" viewBox="0 0 600 200" preserveAspectRatio="none">
    <defs><linearGradient id="fill" x2="0" y2="1"><stop stop-color="#ffaf25" stop-opacity=".38"/><stop offset="1" stop-color="#ffaf25" stop-opacity=".03"/></linearGradient></defs>
    ${[0,50,100,150,200].map(n=>`<path stroke="#82552d" stroke-dasharray="5 5" d="M0 ${n} H600"/>`).join('')}
    ${samples.length?`<path d="${path} V200 H${Math.max(0,600*(samples[0].at-start)/(7*day))} Z" fill="url(#fill)"/>
    <path d="${path}" fill="none" stroke="#ffb329" stroke-width="2.4" vector-effect="non-scaling-stroke"/>`:''}</svg>
    <div class="between days">${Array.from({length:8},(_,i)=>'<span>'+(i===7?'Now':new Date(start+i*day).toLocaleDateString([],{weekday:'short'}))+'</span>').join('')}</div></div>`;
}
function cacheTrends() {
  return `<div class="history"><section class="panel"><div class="between"><span class="caps">Cache usage</span><span class="muted">Last 7 days</span></div>
    ${usageChart()}</section><section class="panel"><h2>Cache settings</h2>${storageSettings()}
    <div class="buttons">${button('View settings','storage-settings')}</div></section></div>
    <section class="panel"><div class="between"><span class="caps">Cache activity</span><a class="gold" href="#storage">Repositories →</a></div>
    ${storage.events.map(v=>`<div class="eventline"><time title="${e(fullTime(v.at))}">${e(elapsed(storage.now-v.at))} ago</time>
    ${cartridge(v.mirror)}<span>${e(v.project || 'Removed mirror')}</span><span class="muted">${e(v.reason)}</span>
    <span class="${v.delta<0?'green':'gold'}">${v.delta<0?'−':'+'}${bytes(Math.abs(v.delta))}</span></div>`).join('') || '<p class="note">No cache size changes in the last seven days.</p>'}</section>`;
}
function storageView() {
  if (!storage) return '<p>Reading storage…</p>';
  const trends = location.hash==='#storage/trends';
  return `<div class="storage"><div class="switch"><h1>Storage</h1><a class="${trends?'':'on'}" href="#storage">Overview</a>
    <a class="${trends?'on':''}" href="#storage/trends">Trends</a><button class="outline end" data-action="storage-settings">Settings</button></div>
    ${storageMetrics()}${trends?cacheTrends():cacheList()}</div>`+
    keys([['Help','#help'],trends?['Overview','#storage']:['Find','focus'],trends?['Activity','#activity']:['Trends','#storage/trends'],['Settings','storage-settings']]);
}

function triggerLabel(run) {
  return run.trigger_kind==='retry'?'Retry '+run.attempt:run.trigger_kind==='scheduled'?'Scheduled':'Manual';
}
function runDetail(run) {
  if (!run) return '<p class="muted">Run a sync to see its progress here.</p>';
  const stages = run.steps ? run.steps.split('|') : legacyStages;
  const current = stages.indexOf(run.stage);
  const steps = stages.map((stage,index)=>{
    const done = run.status==='synced'||index<current;
    const state = done ? 'Done' : index===current ? states[run.status] : 'Waiting';
    return `<div class="prop"><span>${e(stage)}</span><span class="${done?'green':state==='Failed'?'red':'gold'}">${state}</span></div>`;
  });
  return (active(run) ? `<div class="progress" aria-label="${states[run.status]}">${stages.map((_,i)=>`<i class="${i<=current?'lit':''}"></i>`).join('')}</div>` : '') +
    '<p class="muted">'+triggerLabel(run)+(run.scope?' · '+e(run.scope):'')+'</p>' + steps.join('') + runStats(run) + (run.error ? `<pre class="note red">${e(run.error)}</pre>` : '') +
    (run.output ? `<details><summary>Sync output</summary><pre>${e(run.output)}</pre></details>` : '');
}
function detailView(m) {
  const run = runs.find(r=>r.id===selectedRun) ?? runs.find(r=>r.project===m.project);
  const term = filters.detail.search;
  const matches = snapshot.mirrors.filter(r=>repoName(r.source).toLowerCase().includes(term.toLowerCase()));
  return header(active(m)?'Sync in progress':'Mirror inspector','<a href="#mirrors">← Mirrors</a>',serial(m.id)) +
    `<div class="panel flex ${activityClass(m)}">${cartridge(m.id)}<div class="ident">${sourceName(m)}<br><small>${e(m.source)}</small></div>
    <span class="gold">→</span><a class="ident" ${snapshot.demo ? 'href="#destination"' : `href="${e(linkToProject(m.project))}" target="_blank" rel="noopener"`}>${e(m.project)} ↗<br><small>${e(hostname(snapshot.destination.url))}</small></a>${pill(m.status)}</div>
    <div class="muted scope-label">${scopeLabel(m,true)}<br>Last sync · ${m.started_at?e(fullTime(m.started_at)):'—'} · <a class="gold" href="#schedule/${m.id}">Schedule · ${nextLabel(m,snapshot.now)} →</a></div>
    <div class="runs"><section class="panel"><h2>Recent runs</h2>
    ${runs.slice(0,8).map(r=>`<button class="run ${r===run?'selected':''}" data-action="select-run" data-id="${r.id}"><span>${stamp(r.started_at)} · ${triggerLabel(r)}</span>${pill(r.status)}</button>`).join('')||'No runs yet.'}
    <div class="finder">${search('Find a mirror',term)}${term ? matches.map(r=>`<a class="run" href="#detail/${r.id}">${e(repoName(r.source))}</a>`).join('') || 'No matches.' : ''}</div></section>
    <section class="panel"><h2>Run log ${run ? ' / '+e(fullTime(run.started_at)) : ''}</h2>${run && run.project!==m.project ? 'Previous path · '+e(run.project):''}${runDetail(run)}</section></div>
    <div class="actions">${button('Remove mirror','remove',{id:m.id,disabled:active(m)})}<a class="button" href="#edit/${m.id}">Edit mirror</a>${syncButton(m)}</div>` +
    keys([['Back','#mirrors'],['Edit mirror','#edit/'+m.id],['Remove','remove',m.id,active(m)],[m.status==='failed'?'Retry':'Sync','sync',m.id,active(m)]]);
}
function activityView() {
  const f = filters.activity;
  const items = runs.filter(r=>(!f.status||r.status===f.status)&&[repoName(r.source),r.project].join(' ').toLowerCase().includes(f.search.toLowerCase()));
  const run = items.find(r=>r.id===selectedRun) ?? items[0];
  return header('Activity','','Sync runs') + `<div class="tools"><div class="search">${search('Filter by repository or project',f.search)}</div>
    ${selectFilter('status','Filter by result',[['','All results'],...Object.entries(states).filter(([k])=>k!=='pending')],f.status)}</div>
    <div id="table"><div class="row head event">${['Time','ID','Source repository','GitLab project','Result','Run'].map(h=>`<span class="caps">${h}</span>`).join('')}</div>
    ${items.map(r=>`<div data-pick="${r.id}" class="row event ${run===r?'selected':''}"><span>${stamp(r.started_at)}<br><small>${triggerLabel(r)}</small></span>${cartridge(r.mirror_id)}${sourceName(r)}<span>${e(r.project)}</span>${pill(r.status)}
    <button class="act" aria-label="Inspect run ${r.id}" data-action="select-run" data-id="${r.id}">[ ↗ ]</button></div>`).join('') || (runs.length?'No matches on this page.':'No sync runs yet.')}</div>
    ${offset||moreRuns ? '<div class="actions">'+button('Newer','newer',{disabled:!offset})+button('Older','older',{disabled:!moreRuns})+'</div>':''}
    ${run ? `<section class="panel"><div class="flex"><div class="ident">${sourceName(run)} · ${e(fullTime(run.started_at))}</div>
    ${run.mirror_id ? `<a class="button" href="#detail/${run.mirror_id}">Open mirror</a>`:'Mirror removed'}</div>${runDetail(run)}</section>`:''}`+
    keys([['Back','#mirrors'],['Filter','focus'],['Inspect','#detail/'+run?.mirror_id,null,!run?.mirror_id]]);
}
function helpView() {
  return header('Operator guide','<a href="#mirrors">Close ×</a>','Command Deck') +
    `<section class="panel"><h2>Keyboard controls</h2><div class="help">${[['/','Focus search'],['↑ ↓','Move selection'],['Enter','Inspect or run command'],['Esc','Go back'],['F1 – F5','Actions in the footer'],['R','Retry in inspector']].map(([key,label])=>`<div class="prop"><span>${key}</span>${label}</div>`).join('')}</div></section>
    <section class="panel"><h2>Console</h2><div class="help"><a class="button" href="#mirrors">Mirrors</a><a class="button" href="#add">Add mirror</a><a class="button" href="#activity">Activity</a><a class="button" href="#destination">Destination</a></div></section>
    <p class="note">Sync manually or enable automatic sync under Schedule. The timeline shows up to 64 runs per current mapping over the past 24 hours. <span class="green">■ Synced</span> · <span class="red">× Failed</span> · <span class="gold">■ Queued or syncing</span></p>` + keys([['Close','#mirrors']]);
}
function field(label, name, { value = '', placeholder = '', type = 'text', required = true, readonly = false, hidden = false } = {}) {
  return `<label class="field" ${hidden ? 'hidden' : ''}>${label}<input type="${type}" name="${name}" value="${e(value)}" placeholder="${e(placeholder)}" ${required ? 'required' : ''} ${readonly ? 'readonly' : ''} autocomplete="off" spellcheck="false"></label>`;
}

function properties(rows) {
  return `<dl class="properties">${rows.map(([name, value]) => `<div><dt>${e(name)}</dt><dd ${name==="Project" ? 'id="preview"' : ""}>${e(value)}</dd></div>`).join('')}</dl>`;
}

const editorPanel='<div id="editor" aria-live="off">Loading GitLab settings…</div>';
function mappingView(mirror = null) {
  const cancel = mirror ? '#detail/'+mirror.id : '#mirrors';
  return header(mirror?'Edit mirror':'Add mirror', '<a href="'+cancel+'">← Back</a>') +
    editorPanel + keys([['Cancel',cancel],[mirror?'Review':'Create','review']]);
}

function destinationView() {
  const configured = snapshot.destination;
  if (snapshot.demo) return header('Demo destination', '', 'Local simulation') +
    `<section class="panel"><h2>01 / Connection details</h2>
    ${properties([['Instance', hostname(configured.url)], ['Account', configured.account], ['Mirrors', snapshot.mirrors.length]])}
    <p class="note">All syncs are simulated. Changes last until the demo server restarts. No credentials are needed.</p></section>` +
    editorPanel + keys([['Mirrors','#mirrors'],['Save defaults','review']]);
  return header(configured ? 'GitLab destination' : 'Connect GitLab') + `<form data-form="destination">
    <div class="split panel"><section><h2>01 / Connection</h2>
      ${field('GitLab instance URL', 'url', { type: 'url', value: configured?.url, placeholder: 'https://gitlab.example.com', readonly: Boolean(configured && snapshot.mirrors.length) })}
      ${configured ? '<div class="token-state"><span>Personal access token</span><div class="masked" aria-label="Token saved">••••••••••••••••</div><button type="button" class="text-button" data-action="replace-token">Replace token</button></div>' : ''}
      ${field(configured ? 'New personal access token' : 'Personal access token', 'token', { type: 'password', placeholder: 'Enter access token', required: !configured, hidden: Boolean(configured) })}
      <p class="muted">Required scopes <code>api</code>, <code>write_repository</code></p>
    </section><section><h2>${configured ? 'Connection status' : '02 / After connecting'}</h2>
      <div class="flow">${tape}<div class="wire"></div><span class="module">GITLAB</span></div>
      ${configured ? properties([['Status', 'Connected'], ['Instance', hostname(configured.url)], ['Account', configured.account]]) : '<ol class="onboarding"><li>Add a public clone URL</li><li>Choose a GitLab project path</li><li>Run the first sync</li></ol>'}
    </section></div>
    <p class="form-result" role="status" hidden></p><div class="actions form-footer">
      ${configured ? '<button type="button" data-action="test-connection">Test connection</button>' : ''}
      <button type="submit" class="primary">${configured ? 'Save changes' : 'Connect GitLab'}</button>
    </div></form>` + (configured?editorPanel:'') + keys([['Help','#help'],...(configured ? [['Save defaults','review'],['Test connection','test-connection']] : []),[configured?'Save changes':'Connect GitLab','submit']]);
}

function passwordView(mode) {
  const change = mode === 'password';
  const login = mode === 'login';
  const title = change ? 'Change password' : login ? 'Sign in' : 'Create admin password';
  const label = change ? 'Save password' : login ? 'Sign in' : 'Create password';
  const hint = change ? 'Changing your password signs out other sessions.' :
    login ? 'Enter your ECHO admin password.' : 'Choose a password for ECHO. You’ll use it to sign in after updates.';
  const input = (name, text, complete) => `<label>${text}
    <input name="${name}" autocomplete="${complete}" type="password" maxlength="1024" required></label>`;
  return `<section class="center panel credentials">
    <h2>${change ? 'Admin / Security' : login ? 'Admin / Access' : 'First run / Admin'}</h2>
    <h1>${title}</h1><p class="muted">${hint}</p>
    <form method="post" data-form="${mode}">
      <input type="hidden" name="username" value="admin" autocomplete="username">
      ${change ? input('current', 'Current password', 'current-password') : ''}
      ${input('password', login ? 'Password' : 'New password', login ? 'current-password' : 'new-password')}
      ${login ? '' : input('confirm', 'Confirm new password', 'new-password')}
      <p class="form-result" role="status" hidden></p>
      <div class="actions">${change ? '<a class="button" href="#mirrors">Cancel</a>' : ''}
      <button class="primary" type="submit">${label}</button></div>
    </form>
    <div class="actions">
    ${change && !snapshot.demo ? '<button data-action="clear-cache" class="signout">Clear cache</button>' : ''}
    ${change ? '<button data-action="logout" class="signout">Sign out</button>' : ''}
    </div>
  </section>`;
}

function showAccess(setup) {
  resetEditor();
  loadVersion++;
  snapshot = { destination: null, mirrors: [] };
  runs = [];
  document.querySelector('#storage-settings').close();
  if (dialog.open) dialog.close('cancel');
  document.querySelector('.masthead').classList.add('locked');
  document.querySelector('.masthead').classList.remove('running');
  app.innerHTML = passwordView(setup ? 'setup' : 'login');
  app.setAttribute('aria-busy','false');
  app.querySelector('input[type=password]').focus();
}

function render() {
  document.querySelector('.masthead').classList.remove('locked');
  document.querySelector('[data-nav="admin"]').hidden = !snapshot.admin;
  const { view, id } = route();
  const current = snapshot.mirrors.find((item) => item.id === id);
  const focused = document.activeElement?.dataset.filter;
  const insertAt = focused === 'search' ? document.activeElement.selectionStart : null;
  const connection = document.querySelector('#connection');
  document.querySelector('.brand').classList.toggle('demo', Boolean(snapshot.demo));
  connection.textContent = snapshot.destination ? hostname(snapshot.destination.url) : 'No destination';
  connection.classList.toggle('connected', Boolean(snapshot.destination));
  document.querySelectorAll('[data-nav]').forEach((item) => {
    const selected = item.dataset.nav === (['destination', 'activity', 'storage', 'schedule', 'admin'].includes(view) ? view : 'mirrors');
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  const content = {
    mirrors: mirrorsView,
    detail: () => current ? detailView(current) : missing(),
    add: () => mappingView(),
    edit: () => current ? mappingView(current) : missing(),
    activity: activityView,
    storage: storageView,
    schedule: () => id && !current ? missing() : header(current?'Mirror schedule':'Schedule',
      current?'<a href="#schedule">← All schedules</a>':'',current?serial(id):'Automatic sync')+
      '<div id="schedule"></div>'+keys([['Back',current?'#schedule':'#mirrors'],['Save','save-schedule']]),
    destination: destinationView,
    help: helpView,
    admin: () => snapshot.admin ? passwordView('password') : helpView(),
  };
  app.dataset.view = view;
  const scroll = app.querySelector('#table')?.scrollTop ?? 0;
  resetEditor();
  app.innerHTML = content[view]();
  const schedule=app.querySelector('#schedule');
  if(schedule) mountSchedule(schedule,snapshot,current,api,flash,refresh,e);
  const editor=app.querySelector('#editor');
  if (editor) mount(editor,view,snapshot,current,api,flash);
  if (app.querySelector('#table')) app.querySelector('#table').scrollTop = scroll;
  app.setAttribute('aria-busy', 'false');
  if (focused) {
    const next = app.querySelector(`[data-filter="${focused}"]`);
    next?.focus({preventScroll:true});
    if (insertAt !== null) next?.setSelectionRange(insertAt, insertAt);
  }
}

function missing() {
  return header('Mirror unavailable') + '<p class="panel">This mirror has been removed. <a href="#mirrors">All mirrors</a></p>';
}

function updateActivity(mirrors) {
  document.querySelector('.masthead').classList.toggle('running', mirrors.some(m => m.status === 'syncing'));
}

function animateChanges(previous, previousStorage) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const meter = app.querySelector('.meter rect');
  if (meter && previousStorage?.limit && storage.limit === previousStorage.limit && storage.used !== previousStorage.used) {
    const before = Math.min(100, 100 * previousStorage.used / storage.limit);
    meter.animate([{width: before+'%'}, {width: meter.getAttribute('width')}], {duration:550, easing:'ease-out'});
  }
  const { view, id } = route();
  if (view !== 'mirrors' && view !== 'detail') return;
  const last = new Map(previous.map(m => [m.id, m]));
  for (const m of snapshot.mirrors) {
    const old = last.get(m.id);
    if (m.status !== 'synced' || !old || (!active(old) && m.last_run_id === old.last_run_id)) continue;
    const target = view === 'mirrors' ? app.querySelector(`.row[data-pick="${m.id}"]`)
      : id === m.id ? app.querySelector('.panel.flex') : null;
    target?.animate([{backgroundColor:'#a5df9944'}, {backgroundColor:'transparent'}], 750);
  }
}

async function refresh(version = ++loadVersion) {
  const initial = route();
  const query = initial.view === 'detail' && initial.id ? `/runs?mirror=${initial.id}` : `/runs?offset=${offset}`;
  const [next, history, usage] = await Promise.all([api('/state'), ['detail', 'activity'].includes(initial.view) ? api(query) : null,
    initial.view === 'storage' ? api('/storage') : null]);
  if (version !== loadVersion) return;
  offline = false;
  lastRefresh = performance.now();
  const previous = snapshot.mirrors;
  const previousStorage = storage;
  updateActivity(next.mirrors);
  storage = usage;
  snapshot = next;
  runs = history?.runs ?? [];
  moreRuns = history?.more ?? false;
  if (!snapshot.destination && ['mirrors', 'detail', 'add', 'edit'].includes(initial.view)) {
    location.replace('#destination');
    return;
  }
  render();
  animateChanges(previous, previousStorage);
}

function setError(form, message, error = true) {
  const result = form.querySelector('.form-result');
  result.hidden = false;
  result.classList.toggle('error', error);
  result.textContent = message;
}

function confirmAction(title, message, label, danger = false) {
  const accept = document.querySelector('#confirm-action');
  dialog.returnValue = 'cancel';
  dialog.querySelector('#confirm-art').innerHTML = danger ? cartridge(route().id, true) : tape;
  dialog.classList.toggle('removal', danger);
  dialog.querySelector('#confirm-title').textContent = title;
  dialog.querySelector('#confirm-message').textContent = message;
  accept.textContent = label;
  accept.className = danger ? 'danger' : 'primary';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}

async function submit(form, test = false) {
  if (pending || !form.reportValidity()) return;
  pending = true;
  const data = Object.fromEntries(new FormData(form));
  const buttons = form.querySelectorAll('button');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    switch (form.dataset.form) {
      case 'login':
      case 'setup':
      case 'password': {
        if ('confirm' in data && data.password !== data.confirm) throw new Error('New passwords do not match.');
        await api('/session/' + form.dataset.form, 'POST', data);
        form.reset();
        if (form.dataset.form === 'password') {
          setError(form, 'Password changed. Other sessions have been signed out.', false);
        } else await refresh();
        break;
      }
      case 'destination': {
        const result = await api(test ? '/destination/test' : '/destination', 'POST', data);
        if (test) setError(form, `Connected as ${result.account}.`, false);
        else {
          flash(`Connected as ${result.account}.`);
          if (snapshot.destination) await refresh();
          else location.hash = '#mirrors';
        }
        break;
      }
    }
  } catch (error) { setError(form, error.message); }
  finally {
    pending = false;
    buttons.forEach((button) => { button.disabled = false; });
  }
}

async function act(action, id, button) {
  const mirror = snapshot.mirrors.find((item) => item.id === id);
  switch (action) {
    case 'save-schedule': app.querySelector('#save-schedule')?.click();return;
    case 'review': app.querySelector('#submit')?.click();return;
    case 'storage-pick':
      storageId=id;
      render();
      app.querySelector('.line.selected')?.focus({preventScroll:true});
      app.querySelector('.inline')?.scrollIntoView({block:'nearest'});
      return;
    case 'storage-settings':
      document.querySelector('#settings-body').innerHTML=storageSettings();
      document.querySelector('#storage-settings').showModal();
      return;
    case 'clear-one':
      if (!mirror || !await confirmAction('Clear local cache?', 'Remove the local copy of '+mirror.project+'? The GitLab project and sync history will be kept.', 'Clear cache', true)) return;
      await api('/cache/'+id+'/clear','POST',{});
      flash('Cleared the local copy of '+mirror.project+'.');
      break;
    case 'clear-cache':
      if (await confirmAction('Clear cache?', 'Remove locally cached Git repositories? Your mappings, history and GitLab projects will be kept.', 'Clear cache', true)) {
        await api('/cache/clear', 'POST', {});
        flash('Repository cache cleared.');
        await refresh();
      }
      return;
    case 'logout':
      await api('/session/logout', 'POST', {});
      location.replace('/');
      return;
    case 'focus': app.querySelector('[data-filter="search"]')?.focus(); return;
    case 'submit': app.querySelector('form')?.requestSubmit(); return;
    case 'sync':
      selectedMirror = id;
      await api(`/mirrors/${id}/sync`, 'POST');
      selectedRun = null;
      flash('Sync queued.');
      break;
    case 'sync-all': {
      const accepted = await confirmAction('Sync all mirrors?', 'Sync can overwrite or remove destination branches and tags.', 'Sync all');
      if (!accepted) return;
      const { ids } = await api('/sync', 'POST');
      flash(`${ids.length} ${ids.length === 1 ? 'sync' : 'syncs'} queued.`);
      break;
    }
    case 'remove': {
      if (!mirror) return;
      const accepted = await confirmAction('Remove mirror?', `${repoName(mirror.source)} → ${mirror.project}. This removes the mapping from ECHO. The GitLab project and its contents are kept.`, 'Remove mirror', true);
      if (!accepted) return;
      await api(`/mirrors/${id}`, 'DELETE');
      location.hash = '#mirrors';
      flash('Mirror removed.');
      return;
    }
    case 'select-run': selectedRun = id; render(); return;
    case 'clear': Object.assign(filters.mirrors, { search: '', status: '', source: '' }); render(); return;
    case 'newer': offset = Math.max(0, offset - 100); selectedRun = null; break;
    case 'older': offset += 100; selectedRun = null; break;
    case 'test-connection': await submit(app.querySelector('form'), true); return;
    case 'replace-token': {
      button.closest('.token-state').hidden = true;
      const token = button.closest('form').elements.token;
      token.closest('label').hidden = false;
      token.required = true;
      token.focus();
      return;
    }
    default: return;
  }
  await refresh();
}

app.addEventListener('click', (event) => {
  const picker=event.target.closest('.filter-select');
  if (picker) {
    const items=JSON.parse(picker.dataset.items);
    return openMenu(picker,items,picker.value,i=>{picker.value=items[i][0];updateFilter(picker)});
  }
  const button = event.target.closest('[data-action]');
  if (!button && !event.target.closest('a')) {
    const row = event.target.closest('[data-pick]');
    if (row) {
      if (route().view === 'activity') selectedRun = Number(row.dataset.pick);
      else selectedMirror = Number(row.dataset.pick);
      render();
    }
  }
  if (button) void act(button.dataset.action, Number(button.dataset.id), button).catch((error) => flash(error.message, true));
});

app.addEventListener('submit', (event) => {
  event.preventDefault();
  void submit(event.target);
});

function updateFilter(input) {
  const { view } = route();
  if (input.dataset.filter && filters[view]) {
    filters[view][input.dataset.filter] = input.value;
    render();
  }
}
app.addEventListener('input', (event) => {
  if (event.target.type === 'search') updateFilter(event.target);
});

window.addEventListener('hashchange', () => {
  if (route().view==='schedule') window.scrollTo(0,0);
  if (route().view === 'detail') selectedMirror = route().id;
  if (route().view !== 'mirrors' && app.querySelector('.commands')) filters.mirrors.search = '';
  offset = 0;
  selectedRun = null;
  void refresh().catch((error) => flash(error.message, true));
});

document.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]')) return;
  const { view, id } = route();
  const key = event.key;
  const query = app.querySelector('[data-filter="search"]');
  if (/^F[1-5]$/.test(key)) {
    const target = app.querySelector('footer')?.children[Number(key[1])-1];
    if (target) { event.preventDefault(); if (!event.repeat) target.click(); }
    return;
  }
  if (event.target.matches('input:not([type="search"]),select,textarea,[contenteditable]')) return;
  if (key === 'Escape') {
    if (query?.value) { query.value = ''; updateFilter(query); }
    else if (view !== 'mirrors') location.hash = view === 'edit' ? '#detail/'+id : '#mirrors';
    return;
  }
  if (key === '/' && view === 'schedule') {event.preventDefault();app.querySelector('#find-schedule')?.focus();return;}
  if (key === '/' && query && event.target !== query) { event.preventDefault(); query.focus(); return; }
  const rows = [...app.querySelectorAll('[data-pick]')];
  if (rows.length && ['ArrowUp','ArrowDown'].includes(key)) {
    event.preventDefault();
    const i = rows.findIndex(row => row.classList.contains('selected'));
    rows[(i + (key==='ArrowUp'?-1:1) + rows.length)%rows.length].click();
    app.querySelector('.row.selected')?.scrollIntoView({block:'nearest'});
  }
  if (key==='Enter' && (event.target===query || event.target===document.body)) {
    const command = app.querySelector('.commands > *');
    if (command) {
      filters.mirrors.search = '';
      command.click();
    }
    else if (rows.length) app.querySelector('footer a[href^="#detail/"]')?.click();
  }
  if (key.toLowerCase()==='r' && view==='detail' && event.target!==query && !event.repeat &&
      snapshot.mirrors.find(m=>m.id===id)?.status==='failed') app.querySelector('[data-action="sync"]')?.click();
});

let polling = false;
setInterval(async () => {
  if (polling || (!snapshot.admin && !snapshot.demo) || document.hidden || pending) return;
  const view = route().view;
  if (app.dataset.view!==view) return;
  const dashboard = ['mirrors','storage'].includes(view);
  const elapsedSincePoll = performance.now() - lastRefresh;
  if (offline && elapsedSincePoll < 5000) return;
  const watch = ['schedule','mirrors','detail','activity','storage'].includes(view);
  if (!offline && !snapshot.mirrors.some(active) && !(watch && elapsedSincePoll > (snapshot.automation?.enabled?10000:60000))) return;
  if (document.querySelector('dialog[open],#menu:not([hidden])')) return;
  polling = true;
  const redraw = dashboard || ['detail','activity'].includes(view);
  const version = redraw ? ++loadVersion : loadVersion;
  try {
    if (redraw) {
      await refresh(version);
    } else {
      // Leave unsaved form fields intact while the reels are moving.
      const next = await api('/state');
      if (version !== loadVersion) return;
      offline = false;
      snapshot = next;
      lastRefresh=performance.now();
      app.querySelector('#schedule')?.update(next);
      updateActivity(next.mirrors);
    }
  } catch {
    if (version !== loadVersion) return;
    lastRefresh = performance.now();
    offline = true;
    updateActivity([]);
    if (view === 'mirrors' || view === 'detail') render();
  } finally {
    polling = false;
  }
}, 1400);

void refresh().catch((error) => {
  app.setAttribute('aria-busy', 'false');
  if (!app.querySelector('.credentials')) app.textContent = error.message;
});
