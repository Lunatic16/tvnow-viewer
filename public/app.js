/* ================= TVNOW viewer — app logic ================= */
'use strict';

/* ---------- tiny helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const ls = {
  get(k, d) { try { const v = localStorage.getItem('tvnow.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tvnow.' + k, JSON.stringify(v)); } catch {} },
};
function toast(msg, kind = '') {
  const box = $('#toasts');
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => { t.style.transition = 'opacity .3s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 320); }, 3400);
}
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
function fmtClock(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
function fmtDay(ts) { return new Date(ts).toLocaleDateString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }); }

/* ---------- state ---------- */
const state = {
  channels: [], categories: [], events: [], config: null,
  tab: ls.get('tab', 'channels'),
  group: { channels: ls.get('group.channels', 'All'), events: ls.get('group.events', 'All') },
  favOnly: false, liveOnly: false,
  search: '',
  playing: null,
  source: ls.get('source', 'proxy'),
  favs: new Set(ls.get('favs', [])),
  lastChannel: ls.get('last', null),
  mv: { active: false, tiles: [], layout: ls.get('mv.layout', 'grid'), focused: 0 },
};

/* =================== DATA LOADING =================== */
async function loadChannels() {
  try {
    const r = await fetch('/api/channels');
    const d = await r.json();
    state.channels = d.channels || [];
    state.categories = d.categories || [];
    renderBadges();
    if (state.tab === 'channels') renderPreserving(() => { renderChips(); renderList(); });
  } catch { toast('Could not refresh channels', 'error'); }
}
async function loadEvents() {
  try {
    const r = await fetch('/api/events');
    const d = await r.json();
    state.events = d.events || [];
    state.config = d.config || null;
    renderBadges();
    if (state.tab === 'events') renderPreserving(() => { renderChips(); renderList(); });
  } catch { /* silent */ }
}

/* =================== FILTERING =================== */
function visibleChannels() {
  let list = state.channels;
  if (state.group.channels !== 'All') list = list.filter(c => c.category === state.group.channels);
  if (state.favOnly) list = list.filter(c => state.favs.has(c.slug));
  const q = state.search.trim().toLowerCase();
  if (q) list = list.filter(c => c.name.toLowerCase().includes(q) || (c.mark || '').toLowerCase().includes(q));
  return list;
}
function eventCategories() {
  return [...new Set(state.events.filter(e => e.status !== 'ended').map(e => e.category))].sort();
}
function eventSections() {
  const now = Date.now();
  let list = state.events.filter(e => e.status !== 'ended');
  if (state.liveOnly) list = list.filter(e => e.status === 'live');
  if (state.group.events !== 'All') list = list.filter(e => e.category === state.group.events);
  const q = state.search.trim().toLowerCase();
  if (q) list = list.filter(e => (e.title || '').toLowerCase().includes(q) || (e.channel || '').toLowerCase().includes(q));
  const SOON = 60 * 60 * 1000;
  const sod = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
  const sec = { 'Live Now': [], 'Starting Soon': [], 'Later Today': [], 'Tomorrow': [], 'Upcoming': [] };
  for (const e of list) {
    if (e.status === 'live') sec['Live Now'].push(e);
    else if (e.liveFromTs - now <= SOON) sec['Starting Soon'].push(e);
    else if (e.startTs < sod(now) + 86400000) sec['Later Today'].push(e);
    else if (e.startTs < sod(now) + 2 * 86400000) sec['Tomorrow'].push(e);
    else sec['Upcoming'].push(e);
  }
  for (const k of Object.keys(sec)) sec[k].sort((a, b) => a.startTs - b.startTs);
  return sec;
}

/* =================== BADGES =================== */
function renderBadges() {
  $('#badge247').textContent = state.channels.length;
  const live = state.events.filter(e => e.status === 'live').length;
  const b = $('#badgeEvents');
  b.textContent = live;
  b.classList.toggle('has-live', live > 0);
}

/* =================== CHIPS =================== */
function renderChips() {
  const box = $('#chips');
  box.innerHTML = '';
  const chip = (label, active, onclick, count) => {
    const b = document.createElement('button');
    b.className = 'btn chip' + (active ? ' active' : '');
    b.innerHTML = `${label}${count != null ? `<span class="n">${count}</span>` : ''}`;
    b.onclick = onclick;
    box.appendChild(b);
    return b;
  };
  if (state.tab === 'channels') {
    chip('★ Favorites', state.favOnly, () => { state.favOnly = !state.favOnly; renderChips(); renderList(); });
    chip('All', state.group.channels === 'All', () => { state.group.channels = 'All'; ls.set('group.channels', 'All'); state.favOnly = false; renderChips(); renderList(); });
    for (const cat of state.categories) {
      if (cat === 'All') continue;
      const n = state.channels.filter(c => c.category === cat).length;
      chip(cat, state.group.channels === cat, () => { state.group.channels = cat; ls.set('group.channels', cat); state.favOnly = false; renderChips(); renderList(); }, n);
    }
  } else {
    chip('Live only', state.liveOnly, () => { state.liveOnly = !state.liveOnly; renderChips(); renderList(); });
    chip('All', state.group.events === 'All', () => { state.group.events = 'All'; ls.set('group.events', 'All'); renderChips(); renderList(); });
    for (const cat of eventCategories()) {
      const n = state.events.filter(e => e.status !== 'ended' && e.category === cat).length;
      chip(cat, state.group.events === cat, () => { state.group.events = cat; ls.set('group.events', cat); renderChips(); renderList(); }, n);
    }
  }
}

/* =================== LIST RENDERING =================== */
function renderPreserving(fn) {
  const el = $('#list');
  const st = el.scrollTop;
  fn();
  el.scrollTop = st;
}

function rowFavBtn(slug) {
  const on = state.favs.has(slug);
  const b = document.createElement('button');
  b.className = 'rowfav' + (on ? ' on' : '');
  b.title = on ? 'Remove from favorites' : 'Add to favorites';
  b.innerHTML = '<span class="ico ico-star"></span>';
  b.onclick = (e) => {
    e.stopPropagation();
    if (state.favs.has(slug)) { state.favs.delete(slug); toast('Removed from favorites'); }
    else { state.favs.add(slug); toast('Added to favorites'); }
    ls.set('favs', [...state.favs]);
    renderPreserving(() => { renderChips(); renderList(); });
  };
  return b;
}

function logoImg(slug, mark, cls) {
  const img = document.createElement('img');
  img.className = cls || 'logo';
  img.loading = 'lazy';
  img.alt = mark || slug;
  img.src = `/api/logo/${slug}`;
  img.onerror = () => {
    const d = document.createElement('div');
    d.className = 'logo-fallback';
    d.style.width = img.offsetWidth ? img.offsetWidth + 'px' : '';
    d.textContent = (mark || slug.slice(0, 4)).toUpperCase();
    img.replaceWith(d);
  };
  return img;
}

function makeRow({ num, slug, mark, name, sub, logoCls, rightNodes, thumb }) {
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.slug = slug;
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  if (num != null) {
    const n = document.createElement('span');
    n.className = 'num';
    n.textContent = String(num);
    row.appendChild(n);
  }
  row.appendChild(logoImg(slug, mark, thumb ? 'thumb' : 'logo'));
  const meta = document.createElement('div');
  meta.className = 'meta';
  const nm = document.createElement('div');
  nm.className = 'name';
  nm.textContent = name;
  const sb = document.createElement('div');
  sb.className = 'sub';
  sb.textContent = sub || '';
  meta.append(nm, sb);
  row.appendChild(meta);
  const right = document.createElement('div');
  right.className = 'right';
  (rightNodes || []).forEach(n => right.appendChild(n));
  row.appendChild(right);
  row.onclick = () => rowActivated(slug);
  row.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rowActivated(slug); }
  };
  return row;
}

function rowActivated(slug) {
  if (state.mv.active) assignTile(slug);
  else playChannel(slug);
}

function renderChannels() {
  const list = $('#list');
  list.innerHTML = '';
  const vis = visibleChannels();
  const numBySlug = new Map(state.channels.map((c, i) => [c.slug, i + 1]));
  if (!vis.length) {
    list.innerHTML = `<div class="empty"><h3>No channels found</h3><div>Try clearing the search or group filter.</div></div>`;
    return;
  }
  for (const ch of vis) {
    const right = [rowFavBtn(ch.slug)];
    if (state.playing === ch.slug) {
      const lb = document.createElement('span');
      lb.className = 'live-badge';
      lb.textContent = 'PLAYING';
      right.unshift(lb);
    }
    const row = makeRow({
      num: numBySlug.get(ch.slug),
      slug: ch.slug, mark: ch.mark, name: ch.name,
      sub: ch.category,
      rightNodes: right,
    });
    if (state.playing === ch.slug) row.classList.add('playing');
    list.appendChild(row);
  }
}

const SECTION_ORDER = ['Live Now', 'Starting Soon', 'Later Today', 'Tomorrow', 'Upcoming'];

function renderEvents() {
  const list = $('#list');
  list.innerHTML = '';
  const sec = eventSections();
  let any = false;
  for (const key of SECTION_ORDER) {
    const items = sec[key];
    if (!items.length) continue;
    any = true;
    const head = document.createElement('div');
    head.className = 'section-head' + (key === 'Live Now' ? ' live-now' : '');
    head.innerHTML = `${key === 'Live Now' ? '<span class="ico ico-live"></span>' : ''}${key} <span class="cnt">${items.length}</span>`;
    list.appendChild(head);
    for (const ev of items) {
      const right = [rowFavBtn(ev.slug)];
      if (ev.status === 'live') {
        const lb = document.createElement('span');
        lb.className = 'live-badge';
        lb.textContent = 'LIVE';
        right.unshift(lb);
      } else {
        const cd = document.createElement('span');
        cd.className = 'countdown';
        cd.dataset.livefrom = ev.liveFromTs;
        cd.dataset.start = ev.startTs;
        updateCountdown(cd);
        right.unshift(cd);
      }
      const srcLabel = ev.sourceCount > 1 ? ` • ${ev.sourceCount} sources` : '';
      const row = makeRow({
        slug: ev.slug, mark: ev.channel, name: ev.title,
        sub: `${ev.category} • ${ev.channel}${srcLabel} • ${ev.status === 'live' ? 'until ' + fmtClock(ev.endTs) : 'starts ' + fmtDay(ev.startTs)}`,
        thumb: true,
        rightNodes: right,
      });
      if (state.playing === ev.slug) row.classList.add('playing');
      list.appendChild(row);
    }
  }
  if (!any) {
    list.innerHTML = `<div class="empty"><h3>No events right now</h3><div>Events appear here automatically as live fixtures show up in the guide${state.liveOnly ? ' (Live only filter is on)' : ''}.</div></div>`;
  }
}

function renderList() { if (state.tab === 'channels') renderChannels(); else renderEvents(); highlightRow(); }

function highlightRow() {
  const slug = state.playing;
  $$('#list .row').forEach(r => r.classList.toggle('playing', !!slug && r.dataset.slug === slug));
  if (slug) {
    const row = $(`#list .row[data-slug="${slug}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
}

function renderListPlain() { renderChips(); renderList(); }

/* =================== COUNTDOWN TICK =================== */
function updateCountdown(el) {
  const liveAt = +el.dataset.livefrom;
  const startAt = +el.dataset.start;
  const now = Date.now();
  if (now >= liveAt) el.textContent = 'Starting…';
  else el.textContent = `in ${fmtDur(liveAt - now)}`;
}
setInterval(() => {
  $$('#list .countdown[data-livefrom]').forEach(updateCountdown);
}, 1000);

/* =================== TABS =================== */
function setTab(tab) {
  state.tab = tab;
  ls.set('tab', tab);
  $$('#tabs .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  state.search = $('#search').value = '';
  renderChips();
  renderList();
  $('#search').placeholder = tab === 'channels'
    ? 'Search channels — Enter plays first match'
    : 'Search events — Enter plays first match';
}

/* =================== PLAYBACK ENGINE =================== */
const video = $('#video');
let hls = null;
const retry = { n: 0, timer: null };
let stopped = true;

function channelBySlug(s) { return state.channels.find(c => c.slug === s); }

function srcFor(slug) {
  const ch = channelBySlug(slug);
  if (!ch) return null;
  return state.source === 'direct' ? ch.upstream : `/api/hls/${slug}/master.m3u8`;
}

function destroyHls() {
  if (hls) { try { hls.destroy(); } catch {} hls = null; }
}

function clearRetry() { clearTimeout(retry.timer); retry.timer = null; }

function resetRetry() { retry.n = 0; $('#errorOverlay').hidden = true; }

function showErr(detail) {
  $('#errDetail').textContent = detail;
  $('#errorOverlay').hidden = false;
}

function scheduleRetry(reason) {
  if (stopped || !state.playing) return;
  retry.n++;
  // Fast exponential backoff for the first 5 attempts, then keep probing
  // every 30 s so playback recovers on its own when the upstream recovers.
  const delay = retry.n <= 5 ? Math.min(1000 * 2 ** (retry.n - 1), 8000) : 30000;
  $('#errDetail').textContent = retry.n <= 5
    ? `${reason} — retrying in ${Math.round(delay / 1000)}s (attempt ${retry.n} of 5)…`
    : `The stream source is still unavailable upstream (${reason}). Retrying automatically every 30 s — playback will resume on its own, or press Retry now.`;
  $('#errorOverlay').hidden = false;
  if (retry.n === 6) toast('Upstream stream source is down — will keep retrying every 30 s', 'error');
  clearRetry();
  retry.timer = setTimeout(() => {
    $('#errorOverlay').hidden = true;
    const slug = state.playing;
    if (slug) {
      const src = srcFor(slug);
      if (src) attach(src);
    }
  }, delay);
}

function populateQuality(levels) {
  const sel = $('#cQuality');
  sel.innerHTML = '';
  sel.add(new Option('Quality: Auto', 'auto'));
  (levels || []).forEach((l, i) => {
    sel.add(new Option(l.height ? `${l.height}p` : `${Math.round((l.bitrate || 0) / 1000)} kbps`, String(i)));
  });
}

function attach(src) {
  clearRetry();
  destroyHls();
  video.classList.remove('attached');
  try { video.pause(); } catch {}
  video.removeAttribute('src');
  video.load();
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ liveSyncDurationCount: 3, maxBufferLength: 30, fragLoadingMaxRetry: 4 });
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, (ev, data) => {
      populateQuality(data.levels);
      video.play().catch(() => {});
      resetRetry();
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (ev, data) => {
      const sel = $('#cQuality');
      if (sel.value === 'auto' && hls.levels && hls.levels[data.level]) {
        sel.options[0].text = `Quality: Auto (${hls.levels[data.level].height || ''}p)`;
      }
    });
    hls.on(Hls.Events.ERROR, (ev, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) scheduleRetry(`Network error (${data.details})`);
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { try { hls.recoverMediaError(); } catch { scheduleRetry('Media error'); } }
      else scheduleRetry(`Playback error (${data.details})`);
    });
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = src;
    video.play().catch(() => {});
    video.addEventListener('error', () => scheduleRetry('Stream error'), { once: true });
  } else {
    showErr('HLS playback is not supported in this browser.');
  }
}

function updateNowTitle(ch) {
  $('#nowName').textContent = ch ? ch.name : '—';
  $('#nowMark').textContent = ch && ch.mark ? `[${ch.mark}]` : '';
}

function updateFavStar() {
  $('#favStar').classList.toggle('on', !!state.playing && state.favs.has(state.playing));
}

function playChannel(slug) {
  const ch = channelBySlug(slug);
  if (!ch) return toast('Channel not found', 'error');
  stopped = false;
  state.playing = slug;
  state.lastChannel = { slug, name: ch.name };
  ls.set('last', state.lastChannel);
  $('#idleOverlay').hidden = true;
  updateNowTitle(ch);
  updateFavStar();
  highlightRow();
  const src = srcFor(slug);
  if (src) attach(src);
}

function stopPlayback() {
  stopped = true;
  state.playing = null;
  destroyHls();
  clearRetry();
  try { video.pause(); } catch {}
  video.removeAttribute('src');
  video.load();
  $('#errorOverlay').hidden = true;
  $('#idleOverlay').hidden = false;
  populateQuality([]);
  updateNowTitle(null);
  updateFavStar();
  highlightRow();
}

function stepChannel(dir) {
  const list = visibleChannels();
  if (!list.length) return;
  const cur = state.playing ? list.findIndex(c => c.slug === state.playing) : -1;
  const next = list[((cur + dir) % list.length + list.length) % list.length];
  playChannel(next.slug);
}

/* =================== CONTROLS WIRING =================== */
function wireControls() {
  $('#cPlay').onclick = () => {
    if (state.playing && !video.paused) video.pause();
    else if (state.playing) video.play().catch(() => {});
    else if (state.lastChannel) playChannel(state.lastChannel.slug);
    else if (state.channels.length) playChannel(state.channels[0].slug);
  };
  video.addEventListener('play', () => { $('#cPlay .ico').style.setProperty('--m', 'var(--m-pause)'); $('#cPlay').title = 'Pause'; setPlayIcon('pause'); });
  video.addEventListener('pause', () => setPlayIcon('play'));
  function setPlayIcon(kind) {
    const span = $('#cPlay .ico');
    span.className = 'ico ' + (kind === 'pause' ? 'ico-pause' : 'ico-play');
  }
  $('#cStop').onclick = () => stopPlayback();
  $('#cPrev').onclick = () => stepChannel(-1);
  $('#cNext').onclick = () => stepChannel(1);

  const vol = $('#cVolume');
  vol.value = ls.get('volume', 1);
  video.volume = Number(vol.value);
  vol.oninput = () => {
    video.volume = Number(vol.value);
    video.muted = false;
    ls.set('volume', Number(vol.value));
    updateMuteIcon();
  };
  $('#cMute').onclick = () => { video.muted = !video.muted; updateMuteIcon(); };
  function updateMuteIcon() {
    $('#cMute .ico').className = 'ico ' + (video.muted || video.volume === 0 ? 'ico-mute' : 'ico-vol');
  }

  $('#cQuality').onchange = (e) => {
    if (!hls) return;
    hls.currentLevel = e.target.value === 'auto' ? -1 : Number(e.target.value);
    toast(e.target.value === 'auto' ? 'Quality: Auto' : 'Quality: ' + e.target.selectedOptions[0].textContent);
  };
  $('#cSource').value = state.source;
  $('#cSource').onchange = (e) => {
    state.source = e.target.value;
    ls.set('source', state.source);
    if (state.playing) { const src = srcFor(state.playing); if (src) attach(src); }
    toast(state.source === 'direct' ? 'Source: Direct upstream' : 'Source: Proxied');
  };
  $('#cPip').onclick = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
      else toast('Picture-in-picture unavailable', 'error');
    } catch { toast('Picture-in-picture unavailable', 'error'); }
  };
  $('#cFull').onclick = toggleFullscreen;

  $('#favStar').onclick = () => {
    if (!state.playing) return;
    const s = state.playing;
    if (state.favs.has(s)) state.favs.delete(s); else state.favs.add(s);
    ls.set('favs', [...state.favs]);
    updateFavStar();
    renderPreserving(renderListPlain);
    toast(state.favs.has(s) ? 'Added to favorites' : 'Removed from favorites');
  };

  /* click = pause, dblclick = fullscreen (with click/dispatch guard) */
  let clickTimer = null;
  video.addEventListener('click', () => {
    if (state.mv.active) return;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      if (state.playing) { if (video.paused) video.play().catch(() => {}); else video.pause(); }
    }, 240);
  });
  video.addEventListener('dblclick', () => { clearTimeout(clickTimer); toggleFullscreen(); });

  $('#btnRetry').onclick = () => { resetRetry(); retry.n = 0; if (state.playing) { const src = srcFor(state.playing); if (src) attach(src); } };
  $('#btnDismissErr').onclick = () => { $('#errorOverlay').hidden = true; };
  $('#btnResume').onclick = () => { if (state.lastChannel) playChannel(state.lastChannel.slug); };
}

function toggleFullscreen() {
  const box = $('#playerBox');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (box.requestFullscreen) box.requestFullscreen().catch(() => toast('Fullscreen unavailable', 'error'));
}

/* fullscreen idle fade */
let idleTimer = null;
function resetIdle() {
  $('#controls').classList.remove('idle');
  clearTimeout(idleTimer);
  if (document.fullscreenElement) idleTimer = setTimeout(() => $('#controls').classList.add('idle'), 3000);
}
['mousemove', 'touchstart', 'keydown', 'mousedown'].forEach(ev =>
  document.addEventListener(ev, () => { if (document.fullscreenElement) resetIdle(); }, { passive: true }));
document.addEventListener('fullscreenchange', () => {
  $('#controls').classList.toggle('fs', !!document.fullscreenElement);
  resetIdle();
});

/* =================== TABS + SEARCH WIRING =================== */
function wireSidebar() {
  $$('#tabs .tab').forEach(t => { t.onclick = () => setTab(t.dataset.tab); });
  const search = $('#search');
  search.addEventListener('input', () => {
    state.search = search.value;
    renderPreserving(renderList);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = state.search.trim().toLowerCase();
    if (!q) return;
    if (state.tab === 'channels') {
      const first = visibleChannels()[0];
      if (first) { playChannel(first.slug); toast(`Playing ${first.name}`); }
    } else {
      const sec = eventSections();
      const first = SECTION_ORDER.map(k => sec[k][0]).find(Boolean);
      if (first) {
        playChannel(first.slug);
        toast(first.status === 'live' ? `Playing ${first.title}` : `${first.title} starts ${fmtDay(first.startTs)} — playing its channel`);
      }
    }
  });
}

/* =================== PLAYLISTS DIALOG =================== */
function wirePlaylists() {
  const modal = $('#plModal');
  let kind = '247';
  function open() {
    modal.hidden = false;
    fillFilterOptions();
    updatePlUrl();
  }
  $('#btnPlaylists').onclick = open;
  $('#plClose').onclick = () => { modal.hidden = true; };
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) modal.hidden = true; });

  $$('.pl-kind').forEach(b => b.onclick = () => {
    kind = b.dataset.kind;
    $$('.pl-kind').forEach(x => x.classList.toggle('active', x === b));
    fillFilterOptions();
    updatePlUrl();
  });
  $$('.pl-kind').forEach(x => x.classList.toggle('active', x.dataset.kind === '247'));

  ['plGroup', 'plCategory', 'plLive', 'plEnded'].forEach(id => {
    const el = $('#' + id);
    el.onchange = updatePlUrl;
  });

  function fillFilterOptions() {
    const g = $('#plGroup');
    const c = $('#plCategory');
    const keepG = state.group.channels;
    g.innerHTML = '';
    g.add(new Option('All groups', 'All'));
    state.categories.filter(x => x !== 'All').forEach(x => g.add(new Option(x, x)));
    g.value = keepG;
    c.innerHTML = '';
    c.add(new Option('All categories', 'All'));
    eventCategories().forEach(x => c.add(new Option(x, x)));
    c.value = 'All';
    g.disabled = kind === 'events';
    c.disabled = kind !== 'events';
    $('#plLive').disabled = kind !== 'events';
    $('#plEnded').disabled = kind !== 'events';
  }

  function plUrl() {
    const p = new URLSearchParams();
    const g = $('#plGroup').value, c = $('#plCategory').value;
    if (kind !== 'events' && g && g !== 'All') p.set('group', g);
    if (kind === 'events') {
      if (c && c !== 'All') p.set('category', c);
      if ($('#plLive').checked) p.set('live', '1');
      if ($('#plEnded').checked) p.set('includeEnded', '1');
    }
    const qs = p.toString();
    return `${location.origin}/playlist/${kind}.m3u${qs ? '?' + qs : ''}`;
  }

  function updatePlUrl() {
    const url = plUrl();
    $('#plUrl').value = url;
    $('#plOpen').href = url;
    $('#plQr').src = '/api/qr?u=' + encodeURIComponent(url);
  }

  $('#plCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('#plUrl').value); toast('Playlist URL copied'); }
    catch { $('#plUrl').select(); document.execCommand('copy'); toast('Playlist URL copied'); }
  };

  fetch('/api/config').then(r => r.json()).then(d => {
    const c = d.config || {};
    $('#plPre').textContent = `${c.preStartMinutes ?? 15} min`;
    $('#plPost').textContent = `${c.postEndGraceMinutes ?? 30} min`;
    $('#plRet').textContent = `${c.retentionHours ?? 24} h`;
  }).catch(() => {});
}

/* =================== MULTIVIEW =================== */
const mvStreams = new Map();

function refreshPresetSelect() {
  const sel = $('#mvPresetSelect');
  if (!sel) return;
  sel.innerHTML = '';
  sel.add(new Option('Saved presets…', ''));
  const p = ls.get('mvPresets', {});
  Object.keys(p).forEach(k => sel.add(new Option(k, k)));
}

function enterMV(tiles, layout) {
  stopPlayback();
  state.mv.active = true;
  state.mv.tiles = (tiles && tiles.length ? tiles : []).slice(0, 6);
  if (layout) { state.mv.layout = layout; ls.set('mv.layout', layout); }
  $$('.mv-layout').forEach(x => x.classList.toggle('active', x.dataset.layout === state.mv.layout));
  $('#playerWrap').hidden = true;
  $('#multiview').hidden = false;
  $('#btnMultiview').classList.add('active');
  renderMV();
  refreshPresetSelect();
  toast('Multiview — click a channel row to fill the focused tile');
}
function exitMV() {
  state.mv.active = false;
  mvStreams.forEach(h => { try { h.destroy(); } catch {} });
  mvStreams.clear();
  $('#multiview').hidden = true;
  $('#playerWrap').hidden = false;
  $('#btnMultiview').classList.remove('active');
}
function setTileCount(n) {
  const t = state.mv.tiles.slice(0, n);
  while (t.length < n) t.push(null);
  state.mv.tiles = t;
  if (state.mv.focused >= n) state.mv.focused = 0;
  renderMV();
}
function assignTile(slug) {
  if (!state.mv.tiles.length) setTileCount(4);
  const i = state.mv.focused;
  state.mv.tiles[i] = slug;
  renderMV();
  const ch = channelBySlug(slug);
  toast(`Tile ${i + 1}: ${ch ? ch.name : slug}`);
}
function renderMV() {
  const grid = $('#mvGrid');
  const n = state.mv.tiles.length || 4;
  grid.className = `mv-grid n${n} ${state.mv.layout}`;
  grid.innerHTML = '';
  mvStreams.forEach(h => { try { h.destroy(); } catch {} });
  mvStreams.clear();

  state.mv.tiles.forEach((slug, i) => {
    const tile = document.createElement('div');
    tile.className = 'tile' + (i === state.mv.focused ? ' focused' : '');
    tile.draggable = true;
    tile.dataset.i = i;

    if (slug) {
      const v = document.createElement('video');
      v.autoplay = true;
      v.muted = true;
      v.playsInline = true;
      tile.appendChild(v);
      if (window.Hls && Hls.isSupported()) {
        const h = new Hls({ liveSyncDurationCount: 3 });
        h.loadSource(`/api/hls/${slug}/master.m3u8`);
        h.attachMedia(v);
        h.on(Hls.Events.ERROR, (ev, data) => {
          if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            setTimeout(() => {
              try {
                h.loadSource(`/api/hls/${slug}/master.m3u8`);
                h.startLoad();
              } catch { /* tile stream gone offline */ }
            }, 3000);
          }
        });
        mvStreams.set(i, h);
      } else {
        v.src = `/api/hls/${slug}/master.m3u8`;
      }
    } else {
      const empty = document.createElement('div');
      empty.className = 'tile-empty';
      empty.innerHTML = `<span>Tile ${i + 1} — empty</span>`;
      tile.appendChild(empty);
    }

    const bar = document.createElement('div');
    bar.className = 'tile-bar';
    const ch = slug && channelBySlug(slug);
    const name = document.createElement('span');
    name.className = 'tile-name';
    name.textContent = ch ? `${i + 1}. ${ch.name}` : `${i + 1}. —`;
    bar.appendChild(name);

    if (slug) {
      const mute = document.createElement('button');
      mute.className = 'tbtn';
      mute.title = 'Tile audio on/off';
      mute.innerHTML = '<span class="ico ico-mute"></span>';
      mute.onclick = (e) => {
        e.stopPropagation();
        const v = tile.querySelector('video');
        if (!v) return;
        v.muted = !v.muted;
        mute.classList.toggle('on', !v.muted);
        mute.querySelector('.ico').className = 'ico ' + (v.muted ? 'ico-mute' : 'ico-vol');
        toast(`${ch.name} audio ${v.muted ? 'off' : 'on'}`);
      };
      const expand = document.createElement('button');
      expand.className = 'tbtn';
      expand.title = 'Open in main player';
      expand.textContent = '⤢';
      expand.onclick = (e) => { e.stopPropagation(); exitMV(); playChannel(slug); };
      const close = document.createElement('button');
      close.className = 'tbtn';
      close.title = 'Clear tile';
      close.textContent = '×';
      close.onclick = (e) => { e.stopPropagation(); state.mv.tiles[i] = null; renderMV(); };
      bar.append(mute, expand, close);
    }
    tile.appendChild(bar);

    tile.onclick = () => { state.mv.focused = i; $$('.tile').forEach(t => t.classList.toggle('focused', t === tile)); };
    tile.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', String(i)); e.dataTransfer.effectAllowed = 'move'; });
    tile.addEventListener('dragover', (e) => { e.preventDefault(); tile.classList.add('dragover'); });
    tile.addEventListener('dragleave', () => tile.classList.remove('dragover'));
    tile.addEventListener('drop', (e) => {
      e.preventDefault();
      tile.classList.remove('dragover');
      const from = Number(e.dataTransfer.getData('text/plain'));
      if (!Number.isNaN(from) && from !== i) {
        const t = state.mv.tiles;
        [t[from], t[i]] = [t[i], t[from]];
        if (state.mv.focused === from) state.mv.focused = i;
        renderMV();
      }
    });
    grid.appendChild(tile);
  });
}

function wireMultiview() {
  $('#btnMultiview').onclick = () => {
    if (state.mv.active) exitMV();
    else enterMV(state.mv.tiles.length ? state.mv.tiles : [state.playing || null, null, null, null].slice(0, 4));
  };
  $('#mvExit').onclick = exitMV;
  $$('.mv-count').forEach(b => b.onclick = () => {
    $$('.mv-count').forEach(x => x.classList.toggle('active', x === b));
    setTileCount(Number(b.dataset.n));
  });
  $$('.mv-layout').forEach(b => b.onclick = () => {
    state.mv.layout = b.dataset.layout;
    ls.set('mv.layout', state.mv.layout);
    $$('.mv-layout').forEach(x => x.classList.toggle('active', x === b));
    renderMV();
  });
  $(`.mv-layout[data-layout="${state.mv.layout}"]`)?.classList.add('active');

  $('#mvShare').onclick = async () => {
    const tiles = state.mv.tiles.filter(Boolean).join(',');
    const url = `${location.origin}${location.pathname}?view=mv&layout=${state.mv.layout}&tiles=${tiles}`;
    try { await navigator.clipboard.writeText(url); toast('Multiview URL copied'); }
    catch { toast(url, ''); }
  };

  const sel = $('#mvPresetSelect');
  $('#mvSavePreset').onclick = () => {
    const name = prompt('Preset name:', `Wall ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`);
    if (!name) return;
    const p = ls.get('mvPresets', {});
    p[name] = { tiles: state.mv.tiles, layout: state.mv.layout };
    ls.set('mvPresets', p);
    refreshPresetSelect();
    sel.value = name;
    toast(`Preset “${name}” saved`);
  };
  $('#mvDelPreset').onclick = () => {
    const k = sel.value;
    if (!k) return toast('Pick a preset to delete', 'error');
    const p = ls.get('mvPresets', {});
    delete p[k];
    ls.set('mvPresets', p);
    refreshPresetSelect();
    toast(`Preset “${k}” deleted`);
  };
  sel.onchange = () => {
    const p = ls.get('mvPresets', {})[sel.value];
    if (!p) return;
    state.mv.layout = p.layout || 'grid';
    $$('.mv-layout').forEach(x => x.classList.toggle('active', x.dataset.layout === state.mv.layout));
    state.mv.tiles = (p.tiles || []).slice();
    renderMV();
    toast(`Preset “${sel.value}” applied`);
  };
  refreshPresetSelect();
  $$('.mv-count').forEach(b => b.classList.toggle('active', b.dataset.n === '4'));
}

/* =================== COLLAPSE + TOPBAR =================== */
function wireTopbar() {
  $('#btnCollapse').onclick = () => {
    document.body.classList.toggle('collapsed');
    ls.set('collapsed', document.body.classList.contains('collapsed'));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 260);
  };
  if (ls.get('collapsed', false)) document.body.classList.add('collapsed');
}

/* =================== URL PARAMS + RESUME =================== */
function applyUrlParams() {
  const params = new URLSearchParams(location.search);
  if (params.get('view') === 'mv') {
    const tiles = (params.get('tiles') || '').split(',').map(s => s.trim() || null).slice(0, 6);
    enterMV(tiles, params.get('layout') || undefined);
    if (tiles.length < 2) setTileCount(4);
    return true;
  }
  const chSlug = params.get('ch');
  if (chSlug) {
    const ch = channelBySlug(chSlug);
    if (ch) {
      state.lastChannel = { slug: ch.slug, name: ch.name };
      ls.set('last', state.lastChannel);
    }
    return true;
  }
  return false;
}

function showResume() {
  if (state.lastChannel && channelBySlug(state.lastChannel.slug)) {
    const b = $('#btnResume');
    b.hidden = false;
    b.textContent = `Resume ${state.lastChannel.name}`;
  }
}

/* =================== INIT =================== */
async function init() {
  wireControls();
  wireSidebar();
  wirePlaylists();
  wireMultiview();
  wireTopbar();
  $$('#tabs .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === state.tab));
  $('#search').placeholder = state.tab === 'channels'
    ? 'Search channels — Enter plays first match'
    : 'Search events — Enter plays first match';

  await loadChannels();
  await loadEvents();
  const fromUrl = applyUrlParams();
  showResume();
  if (!fromUrl) renderChips(), renderList();

  setInterval(loadChannels, 60000);
  setInterval(loadEvents, 30000);
  window.addEventListener('resize', () => { if (state.mv.active) renderMV.__noop || 0; });
}
init();
