// api/social.js
// Social Studio backend: one endpoint for the hidden /studio scheduler page.
// Auth: Supabase admin session (same login as /#/admin), or SOCIAL_CRON_SECRET for the scheduler tick
// (called every 5 min by .github/workflows/social-scheduler.yml).
// Tables: see setup-social.sql. Optional env: SOCIAL_ADMIN_EMAILS (comma list) to restrict access.
export const config = { runtime: 'edge' };

const SB = 'https://urmwrmeycimtleoeirmn.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CRON_SECRET = process.env.SOCIAL_CRON_SECRET;
const ADMIN_EMAILS = (process.env.SOCIAL_ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const BUCKET = 'social-media';
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
const REMINDER_NETWORKS = ['x', 'linkedin', 'instagram', 'facebook', 'threads', 'tiktok', 'other'];

class HttpError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const nowIso = () => new Date().toISOString();
const isoParam = d => encodeURIComponent(new Date(d).toISOString());

// ---------------------------------------------------------------- Supabase
async function sb(method, path, body, prefer) {
  const headers = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) {
    if (t.includes('social_') && (t.includes('does not exist') || t.includes('schema cache')))
      throw new HttpError('Social tables are missing: run setup-social.sql in Supabase first', 500);
    throw new HttpError(`Database error: ${t.slice(0, 300)}`, 500);
  }
  return t ? JSON.parse(t) : null;
}

async function requireAdmin(req) {
  const h = req.headers.get('Authorization') || '';
  if (!h.startsWith('Bearer ')) throw new HttpError('Not signed in', 401);
  const token = h.slice(7);
  if (CRON_SECRET && token === CRON_SECRET) return { cron: true };
  const r = await fetch(`${SB}/auth/v1/user`, { headers: { apikey: KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new HttpError('Session expired, sign in again', 401);
  const user = await r.json();
  if (ADMIN_EMAILS.length && !ADMIN_EMAILS.includes((user.email || '').toLowerCase()))
    throw new HttpError('This account is not allowed to use Social Studio', 403);
  return user;
}

// ---------------------------------------------------------------- HTTP helper for networks
async function httpJson(url, opts = {}) {
  let r;
  try { r = await fetch(url, { ...opts, headers: { 'User-Agent': 'VorvoSocialStudio/1.0', ...(opts.headers || {}) } }); }
  catch (e) { throw new Error(`Network error: ${e.message}`); }
  const t = await r.text();
  let j = {}; try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${j.message || j.error_description || j.error || t.slice(0, 300)}`);
  return j;
}

// ---------------------------------------------------------------- Bluesky
async function bskySession(cfg) {
  const svc = (cfg.service || 'https://bsky.social').replace(/\/+$/, '');
  const r = await httpJson(`${svc}/xrpc/com.atproto.server.createSession`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: cfg.handle, password: cfg.app_password }) });
  return { svc, jwt: r.accessJwt, did: r.did, handle: r.handle || cfg.handle };
}

async function bskyFacets(text, svc) {
  const enc = new TextEncoder();
  const rng = (a, b) => ({ byteStart: enc.encode(text.slice(0, a)).length, byteEnd: enc.encode(text.slice(0, b)).length });
  const facets = [], spans = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const url = m[0].replace(/[.,;:!?)\]']+$/, '');
    spans.push([m.index, m.index + url.length]);
    facets.push({ index: rng(m.index, m.index + url.length), features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }] });
  }
  const inUrl = i => spans.some(([a, b]) => i >= a && i < b);
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_&/])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu)) {
    if (!inUrl(m.index)) facets.push({ index: rng(m.index, m.index + m[0].length), features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[1] }] });
  }
  for (const m of text.matchAll(/(?<![\w.@])@([a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,})/g)) {
    if (inUrl(m.index)) continue;
    try {
      const { did } = await httpJson(`${svc}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(m[1])}`);
      facets.push({ index: rng(m.index, m.index + m[0].length), features: [{ $type: 'app.bsky.richtext.facet#mention', did }] });
    } catch { /* unknown handle: leave as plain text */ }
  }
  return facets;
}

async function fetchMedia(name) {
  const r = await fetch(`${SB}/storage/v1/object/public/${BUCKET}/${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error(`Image ${name} is missing from storage`);
  return { bytes: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('Content-Type') || 'image/jpeg' };
}

async function publishBluesky(cfg, text, media) {
  const s = await bskySession(cfg);
  const auth = { Authorization: `Bearer ${s.jwt}` };
  const record = { $type: 'app.bsky.feed.post', text, createdAt: nowIso() };
  const facets = await bskyFacets(text, s.svc);
  if (facets.length) record.facets = facets;
  if (media.length) {
    const images = [];
    for (const name of media.slice(0, 4)) {
      const { bytes, type } = await fetchMedia(name);
      if (bytes.length > 1_000_000) throw new Error('Image is over Bluesky’s 1 MB limit');
      const { blob } = await httpJson(`${s.svc}/xrpc/com.atproto.repo.uploadBlob`, {
        method: 'POST', headers: { ...auth, 'Content-Type': type }, body: bytes });
      images.push({ alt: '', image: blob });
    }
    record.embed = { $type: 'app.bsky.embed.images', images };
  }
  const r = await httpJson(`${s.svc}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', record }) });
  return `https://bsky.app/profile/${s.handle}/post/${r.uri.split('/').pop()}`;
}

// ---------------------------------------------------------------- Mastodon
const mastoBase = cfg => { let b = cfg.instance.trim().replace(/\/+$/, ''); return b.startsWith('http') ? b : `https://${b}`; };

async function publishMastodon(cfg, text, media) {
  const base = mastoBase(cfg), auth = { Authorization: `Bearer ${cfg.token}` };
  const ids = [];
  for (const name of media.slice(0, 4)) {
    const { bytes, type } = await fetchMedia(name);
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type }), name);
    let m = await httpJson(`${base}/api/v2/media`, { method: 'POST', headers: auth, body: fd });
    for (let i = 0; i < 8 && !m.url; i++) {
      await new Promise(r => setTimeout(r, 1000));
      m = await httpJson(`${base}/api/v1/media/${m.id}`, { headers: auth });
    }
    ids.push(m.id);
  }
  const body = { status: text };
  if (ids.length) body.media_ids = ids;
  const r = await httpJson(`${base}/api/v1/statuses`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body) });
  return r.url;
}

const PUBLISHERS = { bluesky: publishBluesky, mastodon: publishMastodon };

async function verifyChannel(type, c = {}) {
  if (type === 'bluesky') {
    const cfg = { handle: (c.handle || '').trim().replace(/^@/, ''), app_password: (c.app_password || '').trim(), service: (c.service || '').trim() };
    if (!cfg.handle || !cfg.app_password) throw new HttpError('Handle and app password are required');
    try { const s = await bskySession(cfg); return { name: '@' + s.handle, cfg }; }
    catch (e) { throw new HttpError(`Bluesky said: ${e.message}`); }
  }
  if (type === 'mastodon') {
    const cfg = { instance: (c.instance || '').trim(), token: (c.token || '').trim() };
    if (!cfg.instance || !cfg.token) throw new HttpError('Instance and access token are required');
    cfg.instance = mastoBase(cfg);
    try {
      const me = await httpJson(`${cfg.instance}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${cfg.token}` } });
      return { name: `@${me.acct}@${new URL(cfg.instance).host}`, cfg };
    } catch (e) { throw new HttpError(`Mastodon said: ${e.message}`); }
  }
  if (type === 'reminder') {
    if (!REMINDER_NETWORKS.includes(c.network)) throw new HttpError('Pick a network');
    return { name: (c.label || '').trim() || c.network, cfg: { network: c.network } };
  }
  throw new HttpError('Unknown channel type');
}

const publicChannel = c => ({ id: c.id, type: c.type, name: c.name,
  config: c.type === 'reminder' ? { network: c.config.network } : { handle: c.config.handle || null, instance: c.config.instance || null } });

// ---------------------------------------------------------------- posts
async function recompute(postId) {
  const ds = await sb('GET', `social_deliveries?post_id=eq.${postId}&select=status`);
  const st = new Set(ds.map(d => d.status));
  if (st.has('pending')) return;
  const status = st.has('failed') ? 'failed' : st.has('reminder') ? 'due' : 'sent';
  await sb('PATCH', `social_posts?id=eq.${postId}`, { status, updated_at: nowIso() });
}

async function sendPost(post) {
  const ds = await sb('GET', `social_deliveries?post_id=eq.${post.id}&status=in.(pending,failed)&select=id,social_channels(type,config)`);
  for (const d of ds) {
    const ch = d.social_channels;
    let patch;
    try {
      if (ch.type === 'reminder') patch = { status: 'reminder', error: null };
      else patch = { status: 'sent', url: await PUBLISHERS[ch.type](ch.config, post.text, post.media || []), error: null, sent_at: nowIso() };
    } catch (e) { patch = { status: 'failed', error: String(e.message || e).slice(0, 500) }; }
    await sb('PATCH', `social_deliveries?id=eq.${d.id}`, patch);
  }
  await recompute(post.id);
}

// Publishes due posts. Each post is claimed with a conditional update, so overlapping ticks never double-post.
async function tick(budgetMs = 18000) {
  const deadline = Date.now() + budgetMs;
  await sb('PATCH', `social_posts?status=eq.sending&updated_at=lt.${isoParam(Date.now() - 10 * 60e3)}`, { status: 'scheduled' });
  const due = await sb('GET', `social_posts?status=eq.scheduled&scheduled_at=lte.${isoParam(Date.now())}&select=id&order=scheduled_at&limit=10`);
  let sent = 0;
  for (const { id } of due) {
    if (Date.now() > deadline) break;
    const claimed = await sb('PATCH', `social_posts?id=eq.${id}&status=eq.scheduled`, { status: 'sending', updated_at: nowIso() }, 'return=representation');
    if (!claimed.length) continue;
    await sendPost(claimed[0]);
    sent++;
  }
  return sent;
}

async function savePost(b, postId) {
  const text = String(b.text || '').trim();
  const media = (Array.isArray(b.media) ? b.media : []).map(m => String(m).replace(/[^\w.-]/g, '')).slice(0, 4);
  const action = b.action || 'schedule';
  let channelIds = (Array.isArray(b.channel_ids) ? b.channel_ids : []).map(Number).filter(Number.isFinite);
  if (!text && !media.length) throw new HttpError('Write something or add an image');
  if (action !== 'draft' && !channelIds.length) throw new HttpError('Pick at least one channel');
  if (channelIds.length) {
    const valid = new Set((await sb('GET', `social_channels?id=in.(${channelIds.join(',')})&select=id`)).map(c => c.id));
    channelIds = channelIds.filter(c => valid.has(c));
  }
  let status = 'scheduled', when;
  if (action === 'draft') { status = 'draft'; when = b.scheduled_at || null; }
  else if (action === 'now') when = nowIso();
  else { if (!b.scheduled_at || isNaN(new Date(b.scheduled_at))) throw new HttpError('Pick a date and time'); when = new Date(b.scheduled_at).toISOString(); }

  const row = { text, media, status, scheduled_at: when, updated_at: nowIso() };
  if (postId == null) {
    postId = (await sb('POST', 'social_posts', row, 'return=representation'))[0].id;
  } else {
    const cur = await sb('GET', `social_posts?id=eq.${postId}&select=status`);
    if (!cur.length) throw new HttpError('Post not found', 404);
    if (cur[0].status === 'sending') throw new HttpError('This post is being sent right now');
    await sb('PATCH', `social_posts?id=eq.${postId}`, row);
    await sb('DELETE', `social_deliveries?post_id=eq.${postId}&status=neq.sent`);
  }
  const done = new Set((await sb('GET', `social_deliveries?post_id=eq.${postId}&status=eq.sent&select=channel_id`)).map(d => d.channel_id));
  const fresh = channelIds.filter(c => !done.has(c));
  if (fresh.length) await sb('POST', 'social_deliveries', fresh.map(c => ({ post_id: postId, channel_id: c, status: 'pending' })));
  else if (status === 'scheduled') await recompute(postId);
  return postId;
}

async function state() {
  const sel = 'id,text,media,status,scheduled_at,created_at,updated_at,social_deliveries(id,channel_id,status,url,error,sent_at)';
  const [chans, open, sent, settings] = await Promise.all([
    sb('GET', 'social_channels?select=*&order=id'),
    sb('GET', `social_posts?status=neq.sent&select=${sel}`),
    sb('GET', `social_posts?status=eq.sent&select=${sel}&order=updated_at.desc&limit=300`),
    sb('GET', 'social_settings?key=eq.schedule&select=value'),
  ]);
  const byId = Object.fromEntries(chans.map(c => [c.id, publicChannel(c)]));
  const posts = [...open, ...sent].map(p => ({
    id: p.id, text: p.text, media: p.media, status: p.status, scheduled_at: p.scheduled_at,
    created_at: p.created_at, updated_at: p.updated_at,
    deliveries: p.social_deliveries.filter(d => byId[d.channel_id]).map(d => ({ ...d, channel: byId[d.channel_id] })),
  }));
  return { channels: Object.values(byId), posts, now: nowIso(),
           settings: settings[0]?.value || { slots: ['09:00', '12:30', '17:00'], days: [0, 1, 2, 3, 4, 5, 6] } };
}

// ---------------------------------------------------------------- router
export default async function handler(req) {
  try {
    if (!KEY) throw new HttpError('SUPABASE_SERVICE_ROLE_KEY is not configured', 500);
    const url = new URL(req.url);
    const a = url.searchParams.get('a') || '';
    const id = url.searchParams.get('id');
    const m = req.method;

    // Scheduler pinger: GET or POST ?a=tick with Authorization: Bearer SOCIAL_CRON_SECRET
    const who = await requireAdmin(req);
    if (a === 'tick') return json({ ok: true, sent: await tick() });
    if (who.cron) throw new HttpError('Forbidden', 403);

    const body = async () => { try { return await req.json(); } catch { return {}; } };

    if (a === 'state' && m === 'GET') return json(await state());

    if (a === 'channel' && m === 'POST') {
      const b = await body();
      const { name, cfg } = await verifyChannel(b.type, b.config);
      await sb('POST', 'social_channels', { type: b.type, name, config: cfg });
      return json({ ok: true, name });
    }
    if (a === 'channel' && m === 'DELETE' && id) {
      await sb('DELETE', `social_channels?id=eq.${Number(id)}`);
      for (const p of await sb('GET', 'social_posts?status=in.(due,failed)&select=id')) await recompute(p.id);
      return json({ ok: true });
    }

    if (a === 'media' && m === 'POST') {
      const type = (req.headers.get('Content-Type') || '').split(';')[0].trim();
      if (!IMAGE_TYPES[type]) throw new HttpError('Only JPEG, PNG, GIF or WebP images are supported');
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > 4_000_000) throw new HttpError('Image too large (4 MB max)');
      const name = crypto.randomUUID().replace(/-/g, '').slice(0, 20) + IMAGE_TYPES[type];
      const r = await fetch(`${SB}/storage/v1/object/${BUCKET}/${name}`, {
        method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': type }, body: bytes });
      if (!r.ok) throw new HttpError(`Upload failed: ${(await r.text()).slice(0, 200)}`, 500);
      return json({ name, size: bytes.byteLength });
    }

    if (a === 'post' && m === 'POST') {
      const b = await body();
      const pid = await savePost(b);
      if (b.action === 'now') await tick();
      return json({ id: pid });
    }
    if (a === 'post' && id) {
      const pid = Number(id);
      if (m === 'PUT') { const b = await body(); await savePost(b, pid); if (b.action === 'now') await tick(); return json({ ok: true }); }
      if (m === 'DELETE') { await sb('DELETE', `social_posts?id=eq.${pid}`); return json({ ok: true }); }
    }
    if ((a === 'now' || a === 'retry') && m === 'POST' && id) {
      const pid = Number(id);
      await sb('PATCH', `social_deliveries?post_id=eq.${pid}&status=eq.failed`, { status: 'pending', error: null });
      await sb('PATCH', `social_posts?id=eq.${pid}&status=in.(scheduled,failed,draft)`, { status: 'scheduled', scheduled_at: nowIso(), updated_at: nowIso() });
      await tick();
      return json({ ok: true });
    }
    if (a === 'done' && m === 'POST' && id) {
      const d = await sb('PATCH', `social_deliveries?id=eq.${Number(id)}`, { status: 'sent', sent_at: nowIso() }, 'return=representation');
      if (d.length) await recompute(d[0].post_id);
      return json({ ok: true });
    }

    if (a === 'settings' && m === 'PUT') {
      const b = await body();
      const slots = [...new Set((b.slots || []).filter(s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s)))].sort();
      const days = [...new Set((b.days || []).map(Number).filter(d => d >= 0 && d <= 6))].sort();
      await sb('POST', 'social_settings', { key: 'schedule', value: { slots, days } }, 'resolution=merge-duplicates');
      return json({ ok: true });
    }

    throw new HttpError('Not found', 404);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[social]', e);
    return json({ error: e.message || 'Server error' }, status);
  }
}
