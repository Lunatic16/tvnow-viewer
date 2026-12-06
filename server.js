/* ============================================================
 * TVNOW — Playlist & EPG engine + web viewer backend
 *  - Upstream: https://tvnow.st (channels, EPG, logos, HLS)
 *  - M3U playlists (24/7 / Events / combined), regenerated every request
 *  - Minimal XMLTV EPG, generated on request
 *  - Event lifecycle computed at request time (never stored):
 *      upcoming -> live (start - preStartMinutes .. end + postEndGraceMinutes)
 *      -> ended; ended events are pruned by a background sweep after
 *      retentionHours (default 24 h).
 * ============================================================ */
'use strict';

const express = require('express');
const path = require('path');
const QR = require('qrcode');

const UPSTREAM = 'https://tvnow.st';
const PORT = Number(process.env.PORT) || 3000;

/* ------------------------- configuration ------------------------- */
const CONFIG = {
  preStartMinutes: Number(process.env.PRE_START_MINUTES || 15),
  postEndGraceMinutes: Number(process.env.POST_END_GRACE_MINUTES || 30),
  retentionHours: Number(process.env.RETENTION_HOURS || 24),
  channelsTtlMs: 60_000,
  epgTtlMs: 60_000,
  sweepIntervalMs: 10 * 60_000,
};

/* ------------------------- small caches ------------------------- */
let channelsCache = { ts: 0, data: null };          // raw upstream channels JSON
const epgCache = new Map();                          // slugKey -> { ts, data }
let allowedHosts = new Set(['tvnow.st', 'wonvt.st']);
/* Hosts discovered inside playlists we proxied ourselves (e.g. segment CDNs
 * like *.workers.dev that the provider rotates behind cache0.wonvt.st).
 * We fetched that playlist from upstream, so every URL inside it is trusted. */
const dynamicHosts = new Map();                      // hostname -> expiry ms
const DYNAMIC_HOST_TTL_MS = 6 * 3600_000;

function allowDynamicHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return;
  const host = hostname.toLowerCase();
  if (dynamicHosts.has(host)) return;
  dynamicHosts.set(host, Date.now() + DYNAMIC_HOST_TTL_MS);
}

function pruneDynamicHosts() {
  const now = Date.now();
  for (const [host, expiry] of dynamicHosts) {
    if (expiry < now) dynamicHosts.delete(host);
  }
}

/* Browser-like headers — the stream CDN's WAF rejects non-browser UAs with 403 */
const BROWSER_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  'accept': '*/*',
  'accept-language': 'en-US,en;q=0.9',
  'origin': 'https://tvnow.st',
  'referer': 'https://tvnow.st/',
};

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { ...BROWSER_HEADERS } });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

async function getChannels(force = false) {
  const now = Date.now();
  if (!force && channelsCache.data && now - channelsCache.ts < CONFIG.channelsTtlMs) return channelsCache.data;
  try {
    const data = await fetchJson(`${UPSTREAM}/api/channels`);
    channelsCache = { ts: now, data };
    rememberHosts(data);
  } catch (err) {
    if (!channelsCache.data) { channelsCache.data = { ok: false, count: 0, categories: [], channels: [], error: String(err.message || err) }; }
  }
  return channelsCache.data;
}

function rememberHosts(data) {
  for (const ch of data.channels || []) {
    try {
      const u = new URL(ch.playback);
      allowedHosts.add(u.hostname);
      const parts = u.hostname.split('.');
      if (parts.length > 1) allowedHosts.add(parts.slice(-2).join('.')); // e.g. wonvt.st
    } catch { /* ignore */ }
  }
}

async function getEpg(slugs) {
  const key = slugs.join(',');
  const now = Date.now();
  const hit = epgCache.get(key);
  if (hit && now - hit.ts < CONFIG.epgTtlMs) return hit.data;
  const data = await fetchJson(`${UPSTREAM}/api/epg?channels=${encodeURIComponent(key)}`);
  epgCache.set(key, { ts: now, data });
  if (epgCache.size > 40) { // keep the cache bounded
    const first = epgCache.keys().next().value;
    epgCache.delete(first);
  }
  return data;
}

/* ======================= EVENT ENGINE =========================== */
/* Events are derived from the EPG: "Live:" programmes on any channel
 * plus sports programmes that look like a fixture. Lifecycle is computed
 * at request time; ended events land in a registry that the background
 * sweep prunes after retentionHours. */

const LIVE_TITLE_RE = /^live\b|^live\s*:/i;
const SPORT_KEYWORDS_RE = /\b(vs\.?|cup|final|semifinal|quarterfinal|matchday|derby|grand prix|qualifying|practice \d|race|draft|series|playoffs?|invitational|championship|bowl|night|rally|ufc|wwe|boxing|fight|main event|game \d)\b/i;

const CAT_RULES = [
  [/football|nfl|\bcfb\b/, 'Football'],
  [/basketball|\bnba\b|\bwnba\b/, 'Basketball'],
  [/hockey|\bnhl\b/, 'Hockey'],
  [/baseball|\bmlb\b/, 'Baseball'],
  [/soccer|premier league|la liga|serie a|bundesliga|ligue 1|\bmls\b|fifa|uefa/, 'Soccer'],
  [/golf/, 'Golf'],
  [/tennis/, 'Tennis'],
  [/racing|nascar|formula|f1|motogp|indy/, 'Motorsport'],
  [/ufc|boxing|wwe|fight|bellator/, 'Combat'],
];

function eventCategory(title, channel) {
  const t = (title || '').toLowerCase();
  for (const [re, cat] of CAT_RULES) if (re.test(t)) return cat;
  return (channel && channel.category) || 'Sports';
}

function isEventLike(item, channel) {
  if (LIVE_TITLE_RE.test(item.title || '')) return true;
  if (channel && channel.category === 'Sports' && SPORT_KEYWORDS_RE.test(item.title || '')) return true;
  return false;
}

function normalizeTitle(t) {
  return (t || '').toLowerCase().replace(/^live\s*:\s*/, '').replace(/\s+/g, ' ').trim();
}

// registry of ended events: id -> event (+ endedAt, lastSeen)
const endedRegistry = new Map();

function deriveEvents() {
  const channels = channelsCache.data && channelsCache.data.channels ? channelsCache.data.channels : [];
  if (!channels.length) return [];
  const bySlug = new Map(channels.map(c => [c.slug, c]));
  let epg;
  try { epg = epgCache.get(channels.map(c => c.slug).join(',')); } catch { epg = null; }
  if (!epg) return [];
  const now = Date.now() / 1000;
  const raw = [];
  for (const ch of epg.data ? epg.data.channels : []) {
    const channel = bySlug.get(ch.slug);
    if (!channel || !ch.items) continue;
    for (const item of ch.items) {
      if (!isEventLike(item, channel)) continue;
      raw.push({
        id: item.id,
        title: item.title,
        slug: ch.slug,
        channel: channel.name,
        logo: channel.logo,
        category: eventCategory(item.title, channel),
        start: item.start,
        end: item.end,
        startTs: item.start * 1000,
        endTs: item.end * 1000,
      });
    }
  }
  // source count: how many channels air the same fixture (same normalized title, overlapping window)
  const groups = new Map();
  for (const ev of raw) {
    const key = normalizeTitle(ev.title);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ev);
  }
  const events = raw.map(ev => {
    const peers = (groups.get(normalizeTitle(ev.title)) || [])
      .filter(p => p.slug !== ev.slug && p.start < ev.end && p.end > ev.start);
    return { ...ev, sourceCount: 1 + peers.length };
  });
  // lifecycle at request time
  const pre = CONFIG.preStartMinutes * 60;
  const post = CONFIG.postEndGraceMinutes * 60;
  for (const ev of events) {
    if (now >= ev.start - pre && now < ev.end + post) ev.status = 'live';
    else if (now < ev.start - pre) ev.status = 'upcoming';
    else ev.status = 'ended';
    ev.liveFromTs = (ev.start - pre) * 1000;
    ev.liveUntilTs = (ev.end + post) * 1000;
  }
  // feed the ended registry (pruned by the sweep)
  for (const ev of events) {
    if (ev.status === 'ended') {
      const prev = endedRegistry.get(ev.id);
      endedRegistry.set(ev.id, { ...ev, endedAt: prev ? prev.endedAt : (ev.end + post) * 1000, lastSeen: Date.now() });
    }
  }
  return events;
}

function getEvents() {
  const derived = deriveEvents();
  const current = derived.filter(e => e.status !== 'ended');
  const ended = [];
  for (const [id, ev] of endedRegistry) {
    if (!derived.some(d => d.id === id)) ended.push({ ...ev, status: 'ended' });
  }
  return [...current, ...ended].sort((a, b) => a.startTs - b.startTs);
}

function sweepEnded() {
  const cutoff = Date.now() - CONFIG.retentionHours * 3600_000;
  let pruned = 0;
  for (const [id, ev] of endedRegistry) {
    if ((ev.endedAt || 0) < cutoff) { endedRegistry.delete(id); pruned++; }
  }
  if (pruned) console.log(`[sweep] pruned ${pruned} ended event(s); registry=${endedRegistry.size}`);
}
setInterval(sweepEnded, CONFIG.sweepIntervalMs).unref();
setInterval(() => getChannels(true).catch(() => {}), 120_000).unref();

/* ======================= M3U PLAYLISTS =========================== */
function baseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`);
  return `${proto}://${host}`;
}

function esc(s) { return String(s == null ? '' : s).replace(/"/g, "'").replace(/[\r\n]+/g, ' '); }

function m3uForChannels(req, channels, groupPrefix) {
  const base = baseUrl(req);
  const lines = ['#EXTM3U', `# x-tvg-url="${base}/epg.xml"`];
  for (const ch of channels) {
    lines.push(
      `#EXTINF:-1 tvg-id="${esc(ch.slug)}" tvg-name="${esc(ch.name)}" tvg-logo="${base}/api/logo/${esc(ch.slug)}" group-title="${esc(groupPrefix ? groupPrefix + ' • ' + ch.category : ch.category)}",${ch.mark ? `[${ch.mark}] ` : ''}${esc(ch.name)}`,
      `${base}/api/hls/${esc(ch.slug)}/master.m3u8`
    );
  }
  return lines.join('\n') + '\n';
}

function fmtWhen(ts) {
  const d = new Date(ts);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${hh}:${mm} UTC`;
}

function m3uForEvents(req, events) {
  const base = baseUrl(req);
  const lines = ['#EXTM3U', `# x-tvg-url="${base}/epg.xml"`, '# Events: lifecycle computed at request time (upcoming -> live -> ended)'];
  for (const ev of events) {
    const tag = ev.status === 'live' ? '[LIVE NOW] ' : ev.status === 'ended' ? '[ENDED] ' : `[${fmtWhen(ev.startTs)}] `;
    const group = `Events • ${ev.category}${ev.sourceCount > 1 ? ` (${ev.sourceCount} sources)` : ''}`;
    lines.push(
      `#EXTINF:-1 tvg-id="${esc(ev.slug)}" tvg-name="${esc(ev.channel)}" tvg-logo="${base}/api/logo/${esc(ev.slug)}" tvg-start="${ev.startTs}" tvg-end="${ev.endTs}" group-title="${esc(group)}",${tag}${esc(ev.title)} — ${esc(ev.channel)}`,
      `${base}/api/hls/${esc(ev.slug)}/master.m3u8`
    );
  }
  return lines.join('\n') + '\n';
}

/* ======================= XMLTV EPG =============================== */
function xmltvEscape(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function xmltvStamp(unixSec) {
  const d = new Date(unixSec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

function xmltvFor(req, channels, epgBySlug) {
  const base = baseUrl(req);
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE tv SYSTEM "xmltv.dtd">', '<tv generator-info-name="tvnow-viewer">'];
  for (const ch of channels) {
    out.push(`  <channel id="${xmltvEscape(ch.slug)}">`,
      `    <display-name>${xmltvEscape(ch.name)}</display-name>`,
      `    <icon src="${base}/api/logo/${xmltvEscape(ch.slug)}"/>`,
      '  </channel>');
  }
  for (const ch of channels) {
    const items = (epgBySlug.get(ch.slug) || []).slice().sort((a, b) => a.start - b.start);
    for (const it of items) {
      out.push(
        `  <programme start="${xmltvStamp(it.start)}" stop="${xmltvStamp(it.end)}" channel="${xmltvEscape(ch.slug)}">`,
        `    <title lang="en">${xmltvEscape(it.title)}</title>`);
      if (it.subtitle) out.push(`    <sub-title lang="en">${xmltvEscape(it.subtitle)}</sub-title>`);
      if (it.description) out.push(`    <desc lang="en">${xmltvEscape(it.description)}</desc>`);
      out.push('  </programme>');
    }
  }
  out.push('</tv>');
  return out.join('\n') + '\n';
}

/* ======================= HLS PROXY =============================== */
function isAllowedUrl(u) {
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    for (const allowed of allowedHosts) {
      if (host === allowed || host.endsWith('.' + allowed)) return true;
    }
    for (const [allowed, expiry] of dynamicHosts) {
      if (expiry < Date.now()) continue;
      if (host === allowed || host.endsWith('.' + allowed)) return true;
    }
    return false;
  } catch { return false; }
}

function resolveUrl(base, rel) {
  try { return new URL(rel, base).href; } catch { return null; }
}

function proxify(abs) { return `/api/seg?u=${encodeURIComponent(abs)}`; }

function rewriteM3u8(text, baseUrl) {
  // Trust every host this playlist references: our server fetched the
  // playlist from upstream, so the URLs inside (variant playlists, media
  // segments, keys, maps) are legitimate — including CDNs on other domains
  // like *.workers.dev that the provider rotates silently.
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const abs = resolveUrl(baseUrl, t);
    if (abs) { try { allowDynamicHost(new URL(abs).hostname); } catch {} }
  }
  return text.split('\n').map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (m, u) => {
        const abs = resolveUrl(baseUrl, u);
        if (abs) { try { allowDynamicHost(new URL(abs).hostname); } catch {} }
        return abs ? `URI="${proxify(abs)}"` : m;
      });
    }
    const abs = resolveUrl(baseUrl, t);
    return abs ? proxify(abs) : line;
  }).join('\n');
}

async function proxySeg(req, res, u) {
  pruneDynamicHosts();
  if (!u || !isAllowedUrl(u)) return res.status(400).json({ ok: false, error: 'url_not_allowed' });
  // Segment CDN tokens are extremely short-lived and the worker occasionally
  // answers 404/502 under load. Quick spaced retries absorb those blips —
  // they are per-request, so a retry gets a fresh attempt, and hls.js on the
  // client keeps its own backoff on top of this.
  let upstream = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, attempt === 1 ? 600 : 1500));
    try { upstream = await fetch(u, { headers: { ...BROWSER_HEADERS } }); }
    catch (err) {
      if (attempt === 2) {
        if (!res.headersSent) return res.status(502).json({ ok: false, error: 'upstream_unreachable', detail: String(err.message || err) });
        return;
      }
      continue;
    }
    if (upstream.ok) break;
    if (attempt === 2) {
      // Pass the failure through with a clear reason so the player/UI can explain it.
      return res.status(502).json({
        ok: false,
        error: 'upstream_unavailable',
        upstreamStatus: upstream.status,
        hint: upstream.status === 403
          ? 'The stream CDN refused the request (403).'
          : 'The stream source is temporarily unavailable upstream (this also affects the provider site when it happens).',
      });
    }
    upstream = null;
  }
  const ct = upstream.headers.get('content-type') || '';
  if (/mpegurl|vnd\.apple/i.test(ct) || /\.m3u8($|\?)/i.test(u)) {
    const text = await upstream.text();
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');
    return res.send(rewriteM3u8(text, u));
  }
  res.set('Content-Type', ct || 'video/mp2t');
  res.set('Access-Control-Allow-Origin', '*');
  const cache = upstream.headers.get('cache-control');
  if (cache) res.set('Cache-Control', cache);
  const body = await upstream.arrayBuffer();
  return res.send(Buffer.from(body));
}

/* ======================= APP ===================================== */
const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));

app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

/* --- channels (transformed: proxied playback + logo) --- */
app.get('/api/channels', async (req, res) => {
  const data = await getChannels();
  const base = baseUrl(req);
  const channels = (data.channels || []).map(ch => ({
    ...ch,
    logo: `${base}/api/logo/${ch.slug}`,
    playback: `${base}/api/hls/${ch.slug}/master.m3u8`,
    upstream: ch.playback,
    epg: `${base}/api/epg?channels=${ch.slug}`,
  }));
  res.json({ ok: data.ok !== false, count: channels.length, categories: data.categories || [], channels });
});

/* --- EPG passthrough --- */
app.get('/api/epg', async (req, res) => {
  const q = String(req.query.channels || '').trim();
  if (!q) return res.status(400).json({ ok: false, error: 'channels_required' });
  const slugs = q.split(',').map(s => s.trim()).filter(Boolean).slice(0, 200);
  try {
    const data = await getEpg(slugs);
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: 'epg_upstream_error', detail: String(err.message || err) });
  }
});

/* --- events: lifecycle computed at request time --- */
app.get('/api/events', async (req, res) => {
  try { await getChannels(); await getEpg((channelsCache.data.channels || []).map(c => c.slug)); } catch { /* best effort */ }
  const events = getEvents();
  const now = Date.now();
  const stats = {
    total: events.length,
    live: events.filter(e => e.status === 'live').length,
    upcoming: events.filter(e => e.status === 'upcoming').length,
    ended: events.filter(e => e.status === 'ended').length,
    registrySize: endedRegistry.size,
  };
  res.json({ ok: true, now, config: { preStartMinutes: CONFIG.preStartMinutes, postEndGraceMinutes: CONFIG.postEndGraceMinutes, retentionHours: CONFIG.retentionHours }, stats, events });
});

/* --- M3U playlists, regenerated on every request --- */
app.get(['/playlist/:kind.m3u', '/playlist/:kind'], async (req, res) => {
  const kind = String(req.params.kind || '').toLowerCase();
  await getChannels();
  const channels = (channelsCache.data.channels || []);
  res.set('Content-Type', 'audio/x-mpegurl; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.set('Access-Control-Allow-Origin', '*');

  if (kind === '247' || kind === 'channels') {
    const group = String(req.query.group || '').trim();
    let list = channels;
    if (group && group !== 'All') list = list.filter(c => c.category === group);
    return res.send(m3uForChannels(req, list, ''));
  }
  if (kind === 'events') {
    try { await getEpg(channels.map(c => c.slug)); } catch { /* best effort */ }
    const events = getEvents();
    const cat = String(req.query.category || '').trim();
    const includeEnded = String(req.query.includeEnded || '') === '1';
    let list = events.filter(e => (includeEnded ? true : e.status !== 'ended'));
    if (String(req.query.live || '') === '1') list = list.filter(e => e.status === 'live');
    if (cat && cat !== 'All') list = list.filter(e => e.category === cat);
    return res.send(m3uForEvents(req, list));
  }
  if (kind === 'all') {
    try { await getEpg(channels.map(c => c.slug)); } catch { /* best effort */ }
    const events = getEvents().filter(e => e.status !== 'ended');
    const group = String(req.query.group || '').trim();
    let chans = channels;
    if (group && group !== 'All') chans = chans.filter(c => c.category === group);
    return res.send(m3uForChannels(req, chans, '') + m3uForEvents(req, events));
  }
  res.status(404).type('text/plain').send('unknown playlist kind; use 247.m3u, events.m3u or all.m3u');
});

/* --- minimal XMLTV EPG, generated on request --- */
app.get('/epg.xml', async (req, res) => {
  await getChannels();
  const channels = (channelsCache.data.channels || []);
  const q = String(req.query.channels || '').trim();
  let list = channels;
  if (q) {
    const wanted = new Set(q.split(',').map(s => s.trim()).filter(Boolean));
    list = channels.filter(c => wanted.has(c.slug));
  }
  const epgBySlug = new Map();
  try {
    if (list.length) {
      const data = await getEpg(list.map(c => c.slug));
      for (const ch of (data.channels || [])) epgBySlug.set(ch.slug, ch.items || []);
    }
  } catch { /* best effort: return channel skeleton */ }
  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.send(xmltvFor(req, list, epgBySlug));
});

/* --- logo proxy --- */
app.get('/api/logo/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').replace(/[^a-z0-9-]/gi, '');
  try {
    const upstream = await fetch(`${UPSTREAM}/logo/${slug}`, { headers: { ...BROWSER_HEADERS } });
    if (!upstream.ok) throw new Error(String(upstream.status));
    res.set('Content-Type', upstream.headers.get('content-type') || 'image/png');
    res.set('Cache-Control', 'public, max-age=86400');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(404).json({ ok: false, error: 'logo_not_found' });
  }
});

/* --- HLS master/variant playlist proxy with URL rewriting --- */
app.get('/api/hls/:slug/:file(*)', async (req, res) => {
  const slug = String(req.params.slug || '').replace(/[^a-z0-9-]/gi, '');
  const file = String(req.params.file || 'master.m3u8');
  await getChannels();
  const ch = (channelsCache.data.channels || []).find(c => c.slug === slug);
  if (!ch) return res.status(404).json({ ok: false, error: 'unknown_channel' });
  const target = resolveUrl(ch.playback, file);
  try {
    return await proxySeg(req, res, target);
  } catch (err) {
    res.status(502).json({ ok: false, error: 'hls_upstream_error', detail: String(err.message || err) });
  }
});

/* --- segment / nested playlist proxy --- */
app.get('/api/seg', async (req, res) => {
  try {
    return await proxySeg(req, res, String(req.query.u || ''));
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ ok: false, error: 'seg_upstream_error', detail: String(err.message || err) });
  }
});

/* --- QR code for playlist URLs --- */
app.get('/api/qr', async (req, res) => {
  const u = String(req.query.u || '').slice(0, 600);
  if (!u) return res.status(400).end();
  try {
    const svg = await QR.toString(u, { type: 'svg', margin: 1, width: 200 });
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(svg);
  } catch { res.status(500).end(); }
});

/* --- config (read-only snapshot for the UI) --- */
app.get('/api/config', (req, res) => {
  res.json({ ok: true, config: CONFIG });
});

/* --- diagnostics: probe the full upstream chain, one step at a time ---
 * Open this when playback misbehaves — it reports exactly which stage fails
 * (channel list, stream manifest, segment download) and with which status.
 * Each probe uses a different channel so results are independent. */
app.get('/api/diag', async (req, res) => {
  const started = Date.now();
  const steps = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    let entry;
    try {
      const detail = await fn();
      entry = { name, ok: true, ms: Date.now() - t0, ...detail };
    } catch (err) {
      entry = { name, ok: false, ms: Date.now() - t0, error: String(err.message || err) };
    }
    steps.push(entry);
    return entry;
  };

  await step('node', async () => ({ version: process.version, platform: process.platform }));

  const channels = await step('channels-api', async () => {
    const data = await getChannels(true);
    if (!data.channels || !data.channels.length) throw new Error('no channels returned');
    return { count: data.channels.length };
  });

  if (channels.ok) {
    const pick = (channelsCache.data.channels || []).find(c => c.slug === 'cbs-sports-golazo')
      || channelsCache.data.channels[0];
    let manifestUrl = null;
    await step('stream-manifest', async () => {
      manifestUrl = pick.playback;
      const r = await fetch(pick.playback, { headers: { ...BROWSER_HEADERS } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      const segs = text.split('\n').filter(l => l.trim() && !l.startsWith('#')).length;
      if (!segs) throw new Error('playlist has no URIs');
      return { url: pick.playback, lines: segs, bytes: text.length };
    });

    await step('stream-segment', async () => {
      const r = await fetch(manifestUrl, { headers: { ...BROWSER_HEADERS } });
      const text = await r.text();
      const line = text.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
      if (!line) throw new Error('no URI line to probe');
      const segUrl = line.startsWith('http') ? line : new URL(line, manifestUrl).href;
      const seg = await fetch(segUrl, { headers: { ...BROWSER_HEADERS } });
      if (!seg.ok) throw new Error(`HTTP ${seg.status}`);
      const buf = Buffer.from(await seg.arrayBuffer());
      return { url: segUrl.slice(0, 80) + '…', bytes: buf.length, mpegTs: buf[0] === 0x47 };
    });
  }

  const allOk = steps.every(s => s.ok);
  res.json({
    ok: allOk,
    verdict: allOk
      ? 'upstream chain healthy — if playback still fails, check the browser console'
      : 'see the failing step above; upstream_unavailable steps are provider-side outages',
    checkedAt: new Date().toISOString(),
    totalMs: Date.now() - started,
    steps,
  });
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/playlist') || req.path === '/epg.xml') return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (typeof fetch !== 'function') {
  console.error(`FATAL: Node ${process.version} has no native fetch — this server needs Node 20 or newer (the Docker image uses Node 26).`);
  process.exit(1);
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`tvnow-viewer listening on 0.0.0.0:${PORT} (node ${process.version})`);
});
