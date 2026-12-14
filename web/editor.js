// SPDX-License-Identifier: AGPL-3.0-only
const $ = (s) => document.querySelector(s);
const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const modes = ['All branches', 'Default only', 'Selected'],
  levels = ['Private', 'Internal', 'Public'];

const ids = ['all', 'default', 'selected'];
const cap = (v) => levels.find((l) => l.toLowerCase() === v);
const menu = $('#menu'),
  dialog = $('#review');
let anchor, choices, index, commit;
function closeMenu(focus = true) {
  if (!anchor) return;
  anchor.setAttribute('aria-expanded', false);
  menu.hidden = true;
  if (focus) anchor.focus({ preventScroll: true });
  anchor = null;
}
function position() {
  if (!anchor) return;
  const r = anchor.getBoundingClientRect(),
    up = innerHeight - r.bottom < Math.min(280, choices.length * 48 + 12) && r.top > innerHeight - r.bottom;
  const width = Math.min(innerWidth - 24, Math.max(r.width, anchor.id === 'ns' ? 346 : 230));
  Object.assign(menu.style, {
    width: width + 'px',
    left: Math.max(12, Math.min(r.left, innerWidth - width - 12)) + 'px',
    maxHeight: Math.max(70, Math.min(315, (up ? r.top : innerHeight - r.bottom) - 18)) + 'px',
    top: up ? 'auto' : r.bottom + 4 + 'px',
    bottom: up ? innerHeight - r.top + 4 + 'px' : 'auto',
  });
}
function highlight(n) {
  index = (n + choices.length) % choices.length;
  [...menu.children].forEach((el, i) => el.classList.toggle('cursor', i === index));
  menu.setAttribute('aria-activedescendant', 'option' + index);
  menu.children[index].scrollIntoView({ block: 'nearest' });
}

export function openMenu(a, items, current, callback) {
  if (anchor === a) return closeMenu();
  closeMenu(false);
  prefix = '';
  anchor = a;
  choices = items.map((i) => i[1]);
  commit = callback;
  if (!choices.length) return closeMenu();
  a.setAttribute('aria-expanded', true);
  menu.tabIndex = -1;
  menu.setAttribute('aria-label', a.getAttribute('aria-label') || $('#lbl-' + a.id)?.textContent || 'Choices');
  menu.innerHTML = items
    .map(
      ([key, label, detail], i) =>
        '<div role="option" id="option' +
        i +
        '" data-opt="' +
        i +
        '" aria-selected="' +
        (current === key) +
        '">' +
        esc(label) +
        (detail ? '<small>' + esc(detail) + '</small>' : '') +
        '</div>',
    )
    .join('');
  menu.hidden = false;
  position();
  menu.focus({ preventScroll: true });
  highlight(
    Math.max(
      0,
      items.findIndex(([k]) => k === current),
    ),
  );
}
function choose(n) {
  closeMenu();
  commit(n);
}
menu.onpointermove = (e) => {
  let o = e.target.closest('[role=option]');
  if (o && e.pointerType === 'mouse' && +o.dataset.opt !== index) highlight(+o.dataset.opt);
};
menu.onclick = (e) => {
  let o = e.target.closest('[role=option]');
  if (o) choose(+o.dataset.opt);
};
document.addEventListener('pointerdown', (e) => {
  if (anchor && !menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(false);
});
window.onresize = position;
window.addEventListener('scroll', position);
let prefix = '',
  typing;
document.addEventListener('keydown', (e) => {
  if (dialog.open) return;
  if (anchor) {
    e.stopImmediatePropagation();
    if (e.key === 'Tab') {
      closeMenu();
      return;
    }
    e.preventDefault();
    if (e.key === 'Escape') return closeMenu();
    if (e.key === 'Enter' || e.key === ' ') return choose(index);
    if (e.key === 'Home' || e.key === 'End') return highlight(e.key === 'Home' ? 0 : choices.length - 1);
    if (['ArrowDown', 'ArrowUp'].includes(e.key)) return highlight(index + (e.key === 'ArrowDown' ? 1 : -1));
    if (e.key.length === 1) {
      clearTimeout(typing);
      prefix += e.key.toLowerCase();
      typing = setTimeout(() => (prefix = ''), 650);
      let n = choices.findIndex((v) => v.toLowerCase().startsWith(prefix));
      if (n >= 0) highlight(n);
    }
    return;
  }

  if (e.target.matches('.pick,.filter-select') && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    e.target.click();
  }
});
export function resetEditor() {
  closeMenu(false);
  dialog.close();
  dialog.oninput = dialog.oncancel = null;
  commit = null;
  choices = [];
  dialog.innerHTML = '';
  $('#editor')?.dispose?.();
}
export function mount(app, view, snapshot, mirror, api, flash) {
  const editing = view === 'edit',
    dest = view === 'destination',
    defaults = snapshot.defaults;
  let groups = [],
    branches = [],
    head = '',
    tagCount = 0,
    original,
    prior,
    query = '',
    loading = true,
    ready = false,
    error = '',
    saving = false;
  let timer,
    controller,
    pathTimer,
    pathState = '',
    pathError = '',
    checked = '';
  const m = {
    url: mirror?.source || '',
    manual: editing || !defaults.auto,
    name: '',
    ns: defaults.namespace,
    visibility: cap(defaults.visibility),
    mode: ids.indexOf(defaults.mode),
    tags: defaults.tags,
    auto: defaults.auto,
    chosen: [],
    head: '',
  };
  const alive = () => app.isConnected;
  app.dispose = () => {
    clearTimeout(timer);
    clearTimeout(pathTimer);
    controller?.abort();
  };
  function parsed() {
    try {
      let u = new URL(m.url);
      if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
      let path = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
      if (!path) return null;
      return {
        path,
        name: decodeURIComponent(path.split('/').pop())
          .replace(/[^a-z0-9_.-]+/gi, '-')
          .replace(/^[.-]+|[.]+$/g, ''),
        provider: { 'github.com': 'GitHub', 'gitlab.com': 'GitLab.com', 'codeberg.org': 'Codeberg' }[u.host] || u.host,
      };
    } catch {
      return null;
    }
  }
  const project = (x) => x.ns + '/' + x.name;

  const scope = (x) =>
    x.mode === 0
      ? 'All branches' + (ready ? ' (' + branches.length + ')' : '')
      : x.mode === 1
        ? 'Default · ' + (head || '—')
        : x.chosen.join(', ') || 'None selected';
  const access = {
    Private: 'Only project members have access.',
    Internal: 'Signed-in, non-external GitLab users can read the project.',
    Public: 'Anyone who can reach GitLab can read this project.',
  };
  const dl = (rows) =>
    '<dl class="properties">' +
    rows.map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join('') +
    '</dl>';
  const flow =
    '<div class="flow"><i class="art tape"></i><div class="wire"></div><span class="module">GITLAB</span></div>';
  const pick = (key, label, value) =>
    '<div><span id="lbl-' +
    key +
    '" class="label">' +
    label +
    '</span><button class="pick" id="' +
    key +
    '" aria-haspopup="listbox" aria-expanded="false" aria-controls="menu" aria-labelledby="lbl-' +
    key +
    ' ' +
    key +
    '">' +
    esc(value || 'Choose a branch') +
    '</button></div>';
  const toggle = (key, label, on) =>
    '<button role="switch" class="toggle" id="' +
    key +
    '" aria-checked="' +
    on +
    '">' +
    label +
    ' <small>' +
    (on ? 'ON' : 'OFF') +
    '</small></button>';
  function mapping() {
    return `<section class="panel"><h2>01 / Repository mapping <small>${view === 'edit' ? 'D-' + String(mirror.id).padStart(3, '0') : ''}</small></h2>
<label for="url">Public clone URL</label><input id="url" type="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/project.git" value="${esc(m.url)}" ${view === 'edit' ? 'readonly' : ''}>
<div class="hint spread"><span id="discovery" role="status"></span><button class="link" id="refresh">↻ Refresh</button></div>
<div class="cols gap">${pick('ns', 'GitLab namespace', m.ns)}
<div><div class="spread"><label for="name">Project name</label><button id="autoName" class="link">${m.manual ? '↺ Auto' : 'Auto'}</button></div><input id="name" value="${esc(m.name)}" placeholder="project" spellcheck="false" autocomplete="off"></div></div>
<div class="hint" id="path" role="status"></div></section>`;
  }
  function settings() {
    const dest = view === 'destination';
    return `<section class="panel"><h2>${dest ? '02 / Mirror defaults' : '02 / Mirror settings'}</h2>
${dest ? '<div class="cols">' + pick('ns', 'Default namespace', m.ns) + pick('visibility', 'Default visibility', m.visibility) + '</div><div class="hint">' + access[m.visibility] + '</div>' : ''}
<div class="label ${dest ? 'gap' : ''}">Branch selection</div>
<div class="segments" role="group" aria-label="Branch selection">${modes.map((mde, i) => '<button id="mode' + i + '" aria-pressed="' + (m.mode === i) + '">' + mde + '</button>').join('')}</div>
<div id="scope" class="hint"></div>
${!dest && m.mode === 2 ? `<div class="branchbox"><div class="spread"><input id="filter" placeholder="Search branches" aria-label="Search branches" value="${esc(query)}"><button id="all" class="link">Select all</button><button id="none" class="link">Clear</button></div><div id="list"></div></div><div id="branchCount" class="hint"></div>` : ''}
<div class="cols gap" id="controls">${!dest ? pick('visibility', view === 'edit' ? 'Project visibility' : 'New project visibility', m.visibility) : ''}<div>${toggle('tags', 'Mirror tags', m.tags)}${dest ? toggle('auto', 'Auto-fill project name', m.auto) : ''}</div></div>
${dest ? '' : `<div class="hint">${access[m.visibility]}</div>`}
${m.tags && m.mode !== 0 ? '<p class="note gap">Tags can bring in history from outside your selected branches.</p>' : ''}
</section>`;
  }

  let limit = 150;
  function list() {
    if (!$('#list')) return;
    const chosen = new Set(m.chosen);
    const filtered = branches.filter((b) => b.toLowerCase().includes(query.toLowerCase()));
    const rows = filtered.slice(0, limit);
    $('#list').innerHTML =
      rows
        .map(
          (b) =>
            `<label class="branch"><input type="checkbox" value="${esc(b)}" ${chosen.has(b) ? 'checked' : ''}>${esc(b)}${b === head ? '<small>DEFAULT</small>' : ''}</label>`,
        )
        .join('') || '<p class="note">No matching branches.</p>';
    if (filtered.length > limit)
      $('#list').insertAdjacentHTML('beforeend', '<button id="more">Show more branches</button>');
  }
  function identity() {
    const r = parsed();
    return `<div class="identity"><i class="art big custom" data-id="${view === 'edit' ? 'D-' + String(mirror.id).padStart(3, '0') : 'NEW'}"></i><div><div class="gold">${esc(r?.provider || 'Source')}</div><strong>${esc(r?.path || 'Awaiting URL')}</strong><div class="hint">→ ${esc(project(m))}</div></div></div>`;
  }

  function changes() {
    const same = project(original) === project(m);
    const selected = new Set(m.mode === 1 ? [head] : m.chosen);
    const excluded = prior.refs.filter((r) =>
      r.startsWith('refs/tags/') ? !m.tags : m.mode !== 0 && !selected.has(r.slice(11)),
    );
    const tags = excluded.filter((r) => r.startsWith('refs/tags/')).length;
    const lost = excluded.length - tags;
    const rows = [
      ['Project', project(original), project(m)],
      ...(prior.pending ? [['Pending changes', 'Previous request', 'Replace with this review']] : []),
      ['Branches', scope(original), scope(m)],
      ['Default branch', original.head, m.head],
      ['Tags', original.tags ? 'On' : 'Off', m.tags ? 'On' : 'Off'],
      ['Visibility', original.visibility, m.visibility],
    ]
      .filter((x) => x[1] !== x[2])
      .map(([k, a, b]) => [k, a + ' → ' + b]);
    return {
      rows,
      same,
      lost,
      tags,
      excluded,
      wider: levels.indexOf(m.visibility) > (same ? levels.indexOf(original.visibility) : 0),
      remove: same && excluded.length > 0,
    };
  }
  function summary() {
    const dest = view === 'destination',
      editMode = view === 'edit';
    let rows = dest
      ? [
          ['Namespace', m.ns],
          ['Branches', modes[m.mode]],
          ['Tags', m.tags ? 'Enabled' : 'Disabled'],
          ['Visibility', m.visibility],
          ['Auto-fill', m.auto ? 'Enabled' : 'Disabled'],
        ]
      : [
          ['Destination', new URL(snapshot.destination.url).host],
          ['Project', project(m)],
          ['Branches', scope(m)],
          ['Default branch', m.head || '—'],
          ['Tags', m.tags ? (ready ? 'All ' + tagCount + ' tags' : 'Enabled') : 'Disabled'],
          ['Visibility', m.visibility],
        ];
    let c = editMode ? changes() : null;
    $('#summary').innerHTML =
      `<h2>03 / ${dest ? 'New mirror preview' : editMode ? 'Change preview' : 'Mirror summary'}</h2>${dest ? flow : identity()}
${dest ? '<div class="hint">BaaRai/ARTEX → <span class="gold">' + esc(m.ns) + '/' + (m.auto ? 'ARTEX' : '…') + '</span></div>' : ''}
${editMode ? (c.rows.length ? dl(c.rows) : '<p class="muted">No changes yet.</p>') : dl(rows)}
${editMode && !prior.refs.length ? '<p class="note">No tracked references yet. Existing copies are kept. Sync once before editing to enable removal.</p>' : ''}
${editMode && c.remove ? `<div class="note gap">${c.lost} branches and ${c.tags} tags will stop syncing. Their GitLab copies will be kept by default.</div>` : ''}
${editMode && !c.same ? '<div class="note gap">The original project stays intact. Syncs will use the new path.</div>' : ''}
${editMode && c.wider ? '<div class="hint gold">Visibility increases. Review access before applying.</div>' : ''}
${dest ? '<p class="note gap">Applies to new mirrors only. Existing mirrors keep their settings.</p>' : ''}`;
  }

  function checkPath() {
    clearTimeout(pathTimer);
    const key = project(m);
    if (!m.name) {
      pathState = '';
      return;
    }
    if (editing && key === original.project) {
      pathState = 'Existing mirror';
      return;
    }
    pathState = 'Checking path…';
    pathError = '';
    pathTimer = setTimeout(async () => {
      try {
        await api('/check', 'POST', { project: key });
        if (key !== project(m) || !alive()) return;
        checked = key;
        pathState = 'Available';
      } catch (e) {
        if (key !== project(m) || !alive()) return;
        pathState = '';
        pathError = e.message;
      }
      refresh();
    }, 300);
  }
  function refresh() {
    const group = groups.find((g) => g.path === m.ns);
    const restricted =
      group &&
      cap(group.visibility) &&
      levels.indexOf(m.visibility) > levels.indexOf(cap(group.visibility)) &&
      !(editing && original.visibility === m.visibility && original.ns === m.ns);
    $('#warning').textContent = !group
      ? 'Choose an available namespace.'
      : restricted
        ? 'This namespace allows up to ' + group.visibility + ' visibility.'
        : '';
    $('#submit').disabled = saving || !group || restricted;
    if (dest) {
      $('#scope').textContent = [
        'Include newly created branches.',
        'Follow the source default branch.',
        'Choose branches when adding each mirror.',
      ][m.mode];
      summary();
      return;
    }
    const valid = /^[a-z0-9_][a-z0-9_.-]*$/i.test(m.name) && !/[.]git$|[.]$/i.test(m.name);
    const same = editing && original.project === project(m);
    if (same && prior.blocked) {
      $('#warning').textContent = prior.blocked + ' Choose a new project name.';
      $('#submit').disabled = true;
    }
    $('#discovery').className = loading ? 'gold' : ready ? 'good' : 'bad';
    $('#discovery').textContent = loading
      ? 'Checking references…'
      : error ||
        (!ready
          ? 'Enter an HTTP(S) clone URL without credentials.'
          : '● Accessible · ' +
            branches.length +
            ' branches · ' +
            tagCount +
            ' tags · ' +
            (head ? head + ' is default' : 'No default branch'));
    $('#path').className = 'hint ' + (!valid || (!same && pathError) ? 'bad' : 'good');
    $('#path').innerHTML = !valid
      ? 'Enter a valid project name.'
      : same
        ? 'Existing mirror · ' + esc(project(m))
        : pathError
          ? esc(pathError) + ' <button class="link" id="alternative">Use ' + esc(m.name) + '-mirror →</button>'
          : esc(pathState + ' · ' + project(m));
    $('#scope').textContent = [
      'Track all branches, including new ones.',
      'Follow the source default branch · ' + (head || 'Unavailable'),
      'Choose the branches ECHO should track.',
    ][m.mode];
    const present = new Set(branches);
    const missing = m.chosen.filter((b) => !present.has(b));
    if (m.mode === 2) {
      $('#branchCount').textContent =
        m.chosen.length +
        ' of ' +
        branches.length +
        ' selected' +
        (missing.length
          ? ' · Missing · ' + missing.join(', ') + ' · Clear and reselect'
          : m.chosen.length
            ? ''
            : ' · Select at least one branch');
      $('#branchCount').className = m.chosen.length && !missing.length ? 'hint' : 'hint bad';
      if (!m.chosen.includes(m.head)) m.head = m.chosen.includes(head) ? head : m.chosen[0] || '';
      let holder = $('#headbox');
      if (!holder) {
        holder = document.createElement('div');
        holder.id = 'headbox';
        holder.className = 'gap';
        $('#controls').before(holder);
      }
      holder.innerHTML = m.chosen.length > 1 ? pick('head', 'GitLab default branch', m.head) : '';
    } else m.head = head;
    $('#submit').disabled ||=
      !ready ||
      !valid ||
      (!same && (checked !== project(m) || !!pathError || pathState !== 'Available')) ||
      (m.mode === 1 && !head) ||
      (m.mode === 2 && (!m.chosen.length || missing.length > 0)) ||
      (editing && !changes().rows.length);
    summary();
  }
  function draw(focus) {
    closeMenu(false);
    app.innerHTML = `<div class="layout"><div class="left">${dest ? '' : mapping()}${settings()}</div>
 <aside><section id="summary" class="panel"></section>
 ${dest ? '' : '<p class="note">Sync can overwrite or remove managed branches and tags.</p>'}
 <div role="alert" class="bad" id="warning"></div>
 <div class="actions"><button id="cancel">Cancel</button><button id="submit" class="primary">${dest ? 'Save defaults' : editing ? 'Review changes' : 'Create and sync'}</button></div></aside></div>`;
    list();
    refresh();
    if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  }
  function inspect(reset = false) {
    clearTimeout(timer);
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    if (reset) {
      m.chosen = [];
      query = '';
      if ($('#filter')) $('#filter').value = '';
    }
    ready = false;
    loading = !!parsed();
    error = '';
    branches = [];
    head = '';
    tagCount = 0;
    if (!m.manual) {
      m.name = parsed()?.name || '';
      $('#name').value = m.name;
      checkPath();
    }
    list();
    refresh();
    if (!loading) return;
    timer = setTimeout(async () => {
      try {
        const result = await api('/discover', 'POST', { source: m.url }, signal);
        if (signal.aborted) return;
        branches = result.branches;
        head = result.branch || '';
        tagCount = result.tags;
        ready = branches.length > 0;
        if (!ready) error = 'No branches found.';
        if (editing) original.head = original.mode === 2 ? prior.settings.defaultBranch : head;
        if (!editing && head && !m.chosen.length && m.mode !== 2) m.chosen = [head];
      } catch (e) {
        if (signal.aborted) return;
        error = e.message;
      }
      loading = false;
      list();
      refresh();
    }, 350);
  }
  app.oninput = (e) => {
    const t = e.target;
    if (t.id === 'url') {
      m.url = t.value.trim();
      inspect(true);
    }
    if (t.id === 'name') {
      m.name = t.value.trim();
      m.manual = true;
      $('#autoName').textContent = '↺ Auto';
      checkPath();
      refresh();
    }
    if (t.id === 'filter') {
      query = t.value;
      limit = 150;
      list();
    }
  };
  app.onkeydown = (e) => {
    if (e.key === 'Escape' && e.target.id === 'filter') {
      query = '';
      e.target.value = '';
      list();
      e.stopPropagation();
    }
  };
  app.onchange = (e) => {
    const t = e.target;
    if (t.type === 'checkbox') {
      const chosen = new Set(m.chosen);
      if (t.checked) chosen.add(t.value);
      else chosen.delete(t.value);
      m.chosen = [...chosen].sort();
      refresh();
    }
  };
  app.onclick = (e) => {
    const t = e.target.closest('button');
    if (!t || saving) return;
    const k = t.id;
    if (t.matches('.pick')) {
      const options =
        k === 'ns'
          ? groups.map((g) => [g.path, g.path, g.kind])
          : (k === 'head' ? m.chosen : levels).map((v) => [v, v]);
      return openMenu(t, options, m[k], (i) => {
        m[k] = options[i][0];
        if (k === 'ns' && !dest) checkPath();
        draw(k);
      });
    }
    if (k === 'submit') return dest ? save() : submit();
    if (!k) return;
    if (k === 'refresh') return inspect();
    if (k === 'cancel') {
      location.hash = editing ? '#detail/' + mirror.id : '#mirrors';
      return;
    }
    if (k === 'more') {
      const last = limit;
      limit += 150;
      list();
      $('#list').querySelectorAll('input')[last]?.focus();
      return;
    }
    if (k === 'alternative') {
      m.name += '-mirror';
      m.manual = true;
      checkPath();
    }
    if (k === 'autoName') {
      m.manual = false;
      m.name = parsed()?.name || '';
      checkPath();
    }
    if (k === 'auto' || k === 'tags') m[k] = !m[k];
    if (k.startsWith('mode')) {
      m.mode = Number(k.slice(-1));
      query = '';
    }
    if (k === 'all' || k === 'none') {
      m.chosen = k === 'all' ? [...branches].sort() : [];
      list();
      refresh();
      return;
    }
    draw(k);
  };
  async function save(remove = false) {
    saving = true;
    $('#submit').disabled = true;
    const config = { mode: ids[m.mode], tags: m.tags, visibility: m.visibility.toLowerCase() };
    try {
      if (dest) {
        snapshot.defaults = await api('/defaults', 'POST', { ...config, namespace: m.ns, auto: m.auto });
        flash('Defaults saved for new mirrors.');
      } else {
        const result = await api(editing ? '/mirrors/' + mirror.id : '/mirrors', editing ? 'PATCH' : 'POST', {
          source: m.url,
          project: project(m),
          settings: { ...config, branches: m.chosen, defaultBranch: m.head },
          revision: prior?.revision,
          previousVisibility: prior?.visibility,
          consent: $('#consent')?.checked,
          ...(remove ? { remove: changes().excluded, typed: $('#typed').value } : {}),
        });
        if (alive()) {
          dialog.close();
          location.hash = '#detail/' + result.id;
          flash('Mirror saved. Sync queued.');
        }
      }
    } catch (e) {
      if (alive()) {
        dialog.close();
        flash(e.message, true);
      }
    } finally {
      saving = false;
      if (alive()) refresh();
    }
  }
  function submit() {
    const c = editing ? changes() : null;
    dialog.innerHTML = `<h2 id="reviewtitle">${editing ? 'Review mirror changes' : 'Review first sync'}</h2><div class="gold">${esc(project(m))}</div>
${
  editing
    ? dl(c.rows)
    : dl([
        ['Branches', scope(m)],
        ['Default branch', m.head],
        ['Tags', m.tags ? 'Enabled' : 'Disabled'],
        ['Visibility', m.visibility],
      ])
}
${
  editing && c.remove
    ? `<div class="note">ECHO will stop tracking these references. GitLab keeps them unless you request removal.</div>
<details><summary>Review ${c.lost} branches and ${c.tags} tags</summary><div id="removals">${c.excluded.map(esc).join(' · ')}</div></details>
<button class="toggle" role="switch" aria-checked="false" id="remove">Remove excluded references from GitLab</button>
<div id="verify" hidden><label class="bad" for="typed">Type ${esc(project(m))} to confirm removal</label><input id="typed" autocomplete="off" spellcheck="false"></div>`
    : ''
}
${editing && !c.same ? '<p class="note">The original GitLab project will be preserved.</p>' : ''}
${(editing ? c.wider : m.visibility !== 'Private') ? `<label class="branch gap"><input id="consent" type="checkbox">This includes all retained branches and tags. ${access[m.visibility]}</label>` : ''}
<div class="hint gap">Changes take effect on sync.</div>
<div class="actions"><button id="back">Go back</button><button class="primary" id="apply">${editing ? 'Apply changes' : 'Create and sync'}</button></div>`;
    const remove = $('#remove'),
      apply = $('#apply');
    function check() {
      const destructive = remove?.getAttribute('aria-checked') === 'true';
      if (remove) $('#verify').hidden = !destructive;
      apply.disabled = Boolean(
        (destructive && $('#typed').value !== project(m)) || ($('#consent') && !$('#consent').checked),
      );
      apply.textContent = destructive ? 'Apply and remove' : editing ? 'Apply changes' : 'Create and sync';
      apply.className = destructive ? 'danger' : 'primary';
    }
    if (remove)
      remove.onclick = () => {
        remove.setAttribute('aria-checked', String(remove.getAttribute('aria-checked') !== 'true'));
        $('#typed').value = '';
        check();
        if (!$('#verify').hidden) $('#typed').focus();
      };
    dialog.oncancel = (event) => { if (saving) event.preventDefault(); };
    dialog.oninput = check;
    check();
    $('#back').onclick = () => { if (!saving) dialog.close(); };

    apply.onclick = () => {
      if (!saving && !apply.disabled) {
        apply.disabled = true;
        save(remove?.getAttribute('aria-checked') === 'true');
      }
    };
    dialog.showModal();
    $('#back').focus();
  }
  async function init() {
    try {
      [groups, prior] = await Promise.all([
        api('/namespaces'),
        editing ? api('/mirrors/' + mirror.id + '/config') : null,
      ]);
      if (!alive()) return;
      if (editing) {
        const s = prior.settings,
          i = prior.project.lastIndexOf('/');
        Object.assign(m, {
          ns: prior.project.slice(0, i),
          name: prior.project.slice(i + 1),
          mode: ids.indexOf(s.mode),
          visibility: cap(prior.visibility),
          chosen: s.branches,
          head: s.defaultBranch,
          tags: s.tags,
        });
        original = { ...m, project: prior.project };
        if (!groups.some((g) => g.path === m.ns)) groups.push({ path: m.ns, kind: 'Current', visibility: 'public' });
      }
      loading = false;
      draw();
      if (!dest) inspect();
    } catch (e) {
      if (alive()) {
        app.textContent = e.message;
        const retry = document.createElement('button');
        retry.textContent = 'Retry';
        retry.onclick = init;
        app.append(retry);
      }
    }
  }
  init();
}
