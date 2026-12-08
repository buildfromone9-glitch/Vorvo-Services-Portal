// api/social.js
// Social Studio backend: one endpoint for the hidden /studio scheduler page.
// Auth: Supabase admin session (same login as /#/admin), or SOCIAL_CRON_SECRET for the scheduler tick
// (called every 5 min by .github/workflows/social-scheduler.yml).
// Networks: YouTube, Instagram, TikTok (OAuth apps, see SOCIAL_SETUP.md), Bluesky, Mastodon, and reminder channels.
// Tables: see setup-social.sql. Optional env: SOCIAL_ADMIN_EMAILS (comma list) to restrict access.
export const config = { runtime: 'edge' };

const SB = 'https://urmwrmeycimtleoeirmn.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CRON_SECRET = process.env.SOCIAL_CRON_SECRET;
const ORIGIN = process.env.SOCIAL_ORIGIN || 'https://www.vorvoservices.com';
const ADMIN_EMAILS = (process.env.SOCIAL_ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID, GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const IG_APP_ID = process.env.INSTAGRAM_APP_ID, IG_APP_SECRET = process.env.INSTAGRAM_APP_SECRET;
const TT_KEY = process.env.TIKTOK_CLIENT_KEY, TT_SECRET = process.env.TIKTOK_CLIENT_SECRET;
const TT_DIRECT = (process.env.TIKTOK_DIRECT_POST || '').trim() === '1'; // only after TikTok approves Direct Post for the app
const TT_AUDITED = (process.env.TIKTOK_AUDITED || '').trim() === '1'; // set after TikTok audits Direct Post: posts go public
const IG = 'https://graph.instagram.com/v23.0';
const BUCKET = 'social-media';
const MEDIA_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };
const REMINDER_NETWORKS = ['x', 'linkedin', 'instagram', 'facebook', 'threads', 'tiktok', 'youtube', 'other'];
const OAUTH_TYPES = ['youtube', 'instagram', 'tiktok'];

class HttpError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const nowIso = () => new Date().toISOString();
const isoParam = d => encodeURIComponent(new Date(d).toISOString());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isVideo = n => /\.(mp4|mov|webm|m4v)$/i.test(n);
const mediaUrl = n => `${SB}/storage/v1/object/public/${BUCKET}/${encodeURIComponent(n)}`;
const form = obj => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(obj) });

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
const saveConfig = ch => sb('PATCH', `social_channels?id=eq.${ch.id}`, { config: ch.config });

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
  if (!r.ok) {
    const msg = j.error?.message || j.error_message || j.message || j.error_description ||
      (typeof j.error === 'string' ? j.error : '') || t.slice(0, 300);
    throw new Error(`HTTP ${r.status}: ${msg}`);
  }
  return j;
}

async function fetchMedia(name) {
  const r = await fetch(mediaUrl(name));
  if (!r.ok) throw new Error(`File ${name} is missing from storage`);
  return { bytes: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('Content-Type') || 'application/octet-stream' };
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

async function publishBluesky(ch, post) {
  if (post.media.some(isVideo)) throw new Error('Bluesky videos are not supported here yet: post photos instead');
  const s = await bskySession(ch.config);
  const auth = { Authorization: `Bearer ${s.jwt}` };
  const record = { $type: 'app.bsky.feed.post', text: post.text, createdAt: nowIso() };
  const facets = await bskyFacets(post.text, s.svc);
  if (facets.length) record.facets = facets;
  if (post.media.length) {
    const images = [];
    for (const name of post.media.slice(0, 4)) {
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
const mastoBase = cfg => { const b = cfg.instance.trim().replace(/\/+$/, ''); return b.startsWith('http') ? b : `https://${b}`; };

async function publishMastodon(ch, post) {
  const cfg = ch.config, base = mastoBase(cfg), auth = { Authorization: `Bearer ${cfg.token}` };
  const ids = [];
  for (const name of post.media.slice(0, 4)) {
    const { bytes, type } = await fetchMedia(name);
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type }), name);
    let m = await httpJson(`${base}/api/v2/media`, { method: 'POST', headers: auth, body: fd });
    for (let i = 0; i < 8 && !m.url; i++) { await sleep(1000); m = await httpJson(`${base}/api/v1/media/${m.id}`, { headers: auth }); }
    ids.push(m.id);
  }
  const body = { status: post.text };
  if (ids.length) body.media_ids = ids;
  const r = await httpJson(`${base}/api/v1/statuses`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body) });
  return r.url;
}

// ---------------------------------------------------------------- YouTube
async function googleAccess(ch) {
  const r = await httpJson('https://oauth2.googleapis.com/token', form({
    client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, refresh_token: ch.config.refresh_token, grant_type: 'refresh_token' }));
  return r.access_token;
}

async function publishYouTube(ch, post) {
  const vids = post.media.filter(isVideo);
  if (vids.length !== 1) throw new Error('YouTube needs exactly one video');
  const token = await googleAccess(ch);
  const clean = s => s.replace(/[<>]/g, '');
  const title = clean(post.text.split('\n')[0] || '').slice(0, 100) || 'New video';
  const { bytes, type } = await fetchMedia(vids[0]);
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8',
               'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(bytes.length) },
    body: JSON.stringify({
      snippet: { title, description: clean(post.text).slice(0, 5000), categoryId: '22' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } }) });
  if (!init.ok) throw new Error(`YouTube HTTP ${init.status}: ${(await init.text()).slice(0, 300)}`);
  const up = await httpJson(init.headers.get('Location'), { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
  return `https://www.youtube.com/watch?v=${up.id}`;
}

// ---------------------------------------------------------------- Instagram (Instagram API with Instagram Login)
async function igToken(ch) {
  if (Date.now() - (ch.config.token_at || 0) > 86400e3) { // long-lived tokens last 60 days; refresh daily when used
    try {
      const r = await httpJson(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(ch.config.token)}`);
      ch.config.token = r.access_token; ch.config.token_at = Date.now(); await saveConfig(ch);
    } catch { /* keep the current token */ }
  }
  return ch.config.token;
}
const igPost = (path, params, token) => httpJson(`${IG}/${path}`, form({ ...params, access_token: token }));

// Returns the permalink, or { pending } while Instagram is still processing a video (resumed on the next tick).
async function publishInstagram(ch, post, state) {
  const token = await igToken(ch), uid = ch.config.user_id, m = post.media;
  let container = state && state.startsWith('ig:') ? state.slice(3) : null;
  if (!container) {
    if (!m.length) throw new Error('Instagram needs a photo or video');
    const vid = m.find(isVideo);
    if (vid) container = (await igPost(`${uid}/media`, { media_type: 'REELS', video_url: mediaUrl(vid), caption: post.text, share_to_feed: 'true' }, token)).id;
    else if (m.length === 1) container = (await igPost(`${uid}/media`, { image_url: mediaUrl(m[0]), caption: post.text }, token)).id;
    else {
      const kids = [];
      for (const n of m) kids.push((await igPost(`${uid}/media`, { image_url: mediaUrl(n), is_carousel_item: 'true' }, token)).id);
      container = (await igPost(`${uid}/media`, { media_type: 'CAROUSEL', children: kids.join(','), caption: post.text }, token)).id;
    }
  }
  for (let i = 0; ; i++) {
    const s = await httpJson(`${IG}/${container}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
    if (s.status_code === 'FINISHED' || s.status_code === undefined) break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the media: ${s.status || s.status_code}`);
    if (i >= 4) return { pending: 'ig:' + container };
    await sleep(2500);
  }
  const pub = await igPost(`${uid}/media_publish`, { creation_id: container }, token);
  try { return (await httpJson(`${IG}/${pub.id}?fields=permalink&access_token=${encodeURIComponent(token)}`)).permalink; }
  catch { return `https://www.instagram.com/${ch.config.username || ''}`; }
}

// ---------------------------------------------------------------- TikTok (Content Posting API)
async function ttJson(url, token, body) {
  const j = await httpJson(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) });
  if (j.error && j.error.code && j.error.code !== 'ok') throw new Error(`TikTok: ${j.error.message || j.error.code}`);
  return j.data || {};
}

async function tiktokToken(ch) {
  const r = await httpJson('https://open.tiktokapis.com/v2/oauth/token/', form({
    client_key: TT_KEY, client_secret: TT_SECRET, grant_type: 'refresh_token', refresh_token: ch.config.refresh_token }));
  if (!r.access_token) throw new Error(`TikTok: ${r.error_description || r.error || 'could not refresh login, reconnect TikTok'}`);
  if (r.refresh_token && r.refresh_token !== ch.config.refresh_token) { ch.config.refresh_token = r.refresh_token; await saveConfig(ch); }
  return r.access_token;
}

// Per-post TikTok settings chosen in Studio's TikTok panel (stored in social_settings as tt:<postId>).
async function ttOptions(postId) {
  const r = await sb('GET', `social_settings?key=eq.tt:${postId}&select=value`).catch(() => []);
  return r[0]?.value || {};
}
function cleanTtOptions(t) {
  if (!t || typeof t !== 'object') return null;
  const PL = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
  const o = { privacy_level: PL.includes(t.privacy_level) ? t.privacy_level : '',
    allow_comment: !!t.allow_comment, allow_duet: !!t.allow_duet, allow_stitch: !!t.allow_stitch,
    brand_organic: !!t.brand_organic, brand_content: !!t.brand_content };
  if (o.brand_content && o.privacy_level === 'SELF_ONLY') throw new HttpError('Branded content can’t be private on TikTok');
  return o;
}
async function creatorInfo(chId) {
  const ch = (await sb('GET', `social_channels?id=eq.${Number(chId)}&type=eq.tiktok&select=*`))[0];
  if (!ch) throw new HttpError('TikTok channel not found', 404);
  const token = await tiktokToken(ch);
  const ci = await ttJson('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', token, {});
  return { nickname: ci.creator_nickname, username: ci.creator_username, avatar: ci.creator_avatar_url,
    privacy_level_options: ci.privacy_level_options || [], comment_disabled: !!ci.comment_disabled,
    duet_disabled: !!ci.duet_disabled, stitch_disabled: !!ci.stitch_disabled,
    max_video_post_duration_sec: ci.max_video_post_duration_sec || 600, audited: TT_AUDITED };
}

// Draft mode (default) sends the video to the TikTok app's inbox; you tap Post there. Direct mode posts it.
async function publishTikTok(ch, post) {
  const vids = post.media.filter(isVideo);
  if (vids.length !== 1) throw new Error('TikTok needs exactly one video');
  const token = await tiktokToken(ch);
  const { bytes, type } = await fetchMedia(vids[0]);
  if (bytes.length > 64e6) throw new Error('Video is over 64 MB');
  const source_info = { source: 'FILE_UPLOAD', video_size: bytes.length, chunk_size: bytes.length, total_chunk_count: 1 };
  let direct = ch.config.mode === 'direct';
  let init, profile = `https://www.tiktok.com/@${ch.config.username || ''}`;
  if (direct) {
    try {
      const ci = await ttJson('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', token, {});
      const opts = ci.privacy_level_options || [];
      if (ci.creator_username) profile = `https://www.tiktok.com/@${ci.creator_username}`;
      const o = await ttOptions(post.id);
      // The creator picks who can view it in Studio. Until TikTok audits the app, it only accepts SELF_ONLY.
      let privacy_level = opts.includes(o.privacy_level) ? o.privacy_level : 'SELF_ONLY';
      if (!TT_AUDITED) privacy_level = 'SELF_ONLY';
      init = await ttJson('https://open.tiktokapis.com/v2/post/publish/video/init/', token, {
        post_info: { title: post.text.slice(0, 2200), privacy_level,
          disable_comment: !o.allow_comment || !!ci.comment_disabled, disable_duet: !o.allow_duet || !!ci.duet_disabled,
          disable_stitch: !o.allow_stitch || !!ci.stitch_disabled,
          brand_organic_toggle: !!o.brand_organic, brand_content_toggle: !!o.brand_content },
        source_info });
    } catch (e) {
      // Direct post refused (e.g. unaudited app + public account): fall back to sending it to the TikTok inbox.
      if (!/403|unaudited|private|guidelines/i.test(String(e.message))) throw e;
      console.error('[social] TikTok direct post refused, using inbox:', e.message);
      direct = false;
      init = await ttJson('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', token, { source_info });
    }
  } else {
    init = await ttJson('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', token, { source_info });
  }
  const up = await fetch(init.upload_url, { method: 'PUT',
    headers: { 'Content-Type': type, 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes });
  if (!up.ok) throw new Error(`TikTok upload failed: HTTP ${up.status}`);
  return direct ? profile : { reminder: true };
}

const PUBLISHERS = { bluesky: publishBluesky, mastodon: publishMastodon, youtube: publishYouTube,
                     instagram: publishInstagram, tiktok: publishTikTok };

// ---------------------------------------------------------------- channels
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

const publicChannel = c => ({ id: c.id, type: c.type, name: c.name, config:
  c.type === 'reminder' ? { network: c.config.network } :
  c.type === 'tiktok' ? { mode: c.config.mode || 'inbox' } :
  { handle: c.config.handle || null, instance: c.config.instance || null } });

// ---------------------------------------------------------------- OAuth connect flows
const redirectUri = p => `${ORIGIN}/api/social/oauth/${p}`;
const providerReady = p => p === 'youtube' ? !!(GOOGLE_ID && GOOGLE_SECRET) : p === 'instagram' ? !!(IG_APP_ID && IG_APP_SECRET) : !!(TT_KEY && TT_SECRET);

async function oauthStart(p) {
  if (!OAUTH_TYPES.includes(p)) throw new HttpError('Unknown network');
  if (!providerReady(p)) throw new HttpError(`${p} is not set up yet: add its app keys in Vercel (see SOCIAL_SETUP.md)`);
  const state = crypto.randomUUID();
  await sb('POST', 'social_settings', { key: `oauth:${state}`, value: { p, exp: Date.now() + 15 * 60e3 } }, 'resolution=merge-duplicates');
  const q = (o) => new URLSearchParams(o).toString();
  if (p === 'youtube') return 'https://accounts.google.com/o/oauth2/v2/auth?' + q({
    client_id: GOOGLE_ID, redirect_uri: redirectUri(p), response_type: 'code', access_type: 'offline', prompt: 'consent',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly', state });
  if (p === 'instagram') return 'https://www.instagram.com/oauth/authorize?' + q({
    enable_fb_login: '0', force_authentication: '1', client_id: IG_APP_ID, redirect_uri: redirectUri(p), response_type: 'code',
    scope: 'instagram_business_basic,instagram_business_content_publish', state });
  return 'https://www.tiktok.com/v2/auth/authorize/?' + q({
    client_key: TT_KEY, redirect_uri: redirectUri(p), response_type: 'code',
    scope: TT_DIRECT ? 'user.info.basic,video.upload,video.publish' : 'user.info.basic,video.upload', state });
}

async function oauthFinish(p, code) {
  if (p === 'youtube') {
    const t = await httpJson('https://oauth2.googleapis.com/token', form({
      code, client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, redirect_uri: redirectUri(p), grant_type: 'authorization_code' }));
    if (!t.refresh_token) throw new Error('Google did not return a refresh token: remove the app at myaccount.google.com/permissions and connect again');
    const me = await httpJson('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${t.access_token}` } });
    const item = (me.items || [])[0];
    if (!item) throw new Error('This Google account has no YouTube channel');
    return { name: item.snippet.customUrl || item.snippet.title, cfg: { refresh_token: t.refresh_token, channel_id: item.id } };
  }
  if (p === 'instagram') {
    let t = await httpJson('https://api.instagram.com/oauth/access_token', form({
      client_id: IG_APP_ID, client_secret: IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: redirectUri(p), code: code.replace(/#_$/, '') }));
    if (Array.isArray(t.data)) t = t.data[0];
    const long = await httpJson(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(IG_APP_SECRET)}&access_token=${encodeURIComponent(t.access_token)}`);
    const me = await httpJson(`${IG}/me?fields=user_id,username&access_token=${encodeURIComponent(long.access_token)}`);
    return { name: '@' + me.username, cfg: { token: long.access_token, token_at: Date.now(), user_id: me.user_id || me.id || t.user_id, username: me.username } };
  }
  const t = await httpJson('https://open.tiktokapis.com/v2/oauth/token/', form({
    client_key: TT_KEY, client_secret: TT_SECRET, code, grant_type: 'authorization_code', redirect_uri: redirectUri(p) }));
  if (!t.access_token) throw new Error(t.error_description || t.error || 'TikTok login failed');
  let name = 'TikTok';
  try {
    const u = await httpJson('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', { headers: { Authorization: `Bearer ${t.access_token}` } });
    name = u.data?.user?.display_name || name;
  } catch { /* name is cosmetic */ }
  return { name, cfg: { refresh_token: t.refresh_token, open_id: t.open_id, mode: TT_DIRECT ? 'direct' : 'inbox' } };
}

async function oauthCallback(url) {
  const back = (k, v) => Response.redirect(`${ORIGIN}/studio/#channels?${k}=${encodeURIComponent(v)}`, 302);
  const p = url.searchParams.get('p'), state = url.searchParams.get('state') || '', code = url.searchParams.get('code');
  try {
    if (url.searchParams.get('error')) throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
    const rows = await sb('DELETE', `social_settings?key=eq.${encodeURIComponent('oauth:' + state)}`, undefined, 'return=representation');
    if (!rows || !rows.length || rows[0].value.p !== p || rows[0].value.exp < Date.now()) throw new Error('Login link expired, try Connect again');
    if (!code) throw new Error('No authorization code returned');
    const { name, cfg } = await oauthFinish(p, code);
    const existing = await sb('GET', `social_channels?type=eq.${p}&name=eq.${encodeURIComponent(name)}&select=id`);
    if (existing.length) await sb('PATCH', `social_channels?id=eq.${existing[0].id}`, { config: cfg });
    else await sb('POST', 'social_channels', { type: p, name, config: cfg });
    return back('ok', name);
  } catch (e) {
    console.error('[social oauth]', e);
    return back('err', `${p}: ${e.message}`.slice(0, 300));
  }
}

// ---------------------------------------------------------------- posts
async function recompute(postId) {
  const ds = await sb('GET', `social_deliveries?post_id=eq.${postId}&select=status`);
  const st = new Set(ds.map(d => d.status));
  if (st.has('pending')) return false;
  const status = st.has('failed') ? 'failed' : st.has('reminder') ? 'due' : 'sent';
  await sb('PATCH', `social_posts?id=eq.${postId}`, { status, updated_at: nowIso() });
  return true;
}

const NET_NAMES = { x: 'X', linkedin: 'LinkedIn', instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads',
  tiktok: 'TikTok', youtube: 'YouTube', other: 'Other' };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DEFAULT_NOTIFY = 'buildfromone9@gmail.com';

async function notifySettings() {
  const r = await sb('GET', 'social_settings?key=eq.notify&select=value').catch(() => []);
  return r[0]?.value || { email: DEFAULT_NOTIFY };
}

// Emails the "time to post" alert for reminder channels (Instagram, TikTok, ...), so nothing needs to be open.
async function emailReminder(post, names) {
  const RESEND = process.env.RESEND_KEY;
  const { email } = await notifySettings();
  if (!RESEND || !email) return;
  const nets = [...new Set(names)].join(', ');
  const links = post.media.map((m, i) =>
    `<p><a href="${mediaUrl(m)}?download=${encodeURIComponent(m)}" style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">Download ${isVideo(m) ? 'video' : 'photo'}${post.media.length > 1 ? ' ' + (i + 1) : ''}</a></p>`).join('');
  const html = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
    <h2 style="margin:0 0 8px">Time to post on ${esc(nets)}</h2>
    <p style="color:#555">Download the file, open the app, paste the caption below.</p>
    ${links}
    <p style="font-weight:bold;margin-bottom:4px">Caption</p>
    <pre style="white-space:pre-wrap;background:#f4f4f5;padding:12px;border-radius:6px;font-family:inherit">${esc(post.text || '(no caption)')}</pre>
    <p><a href="${ORIGIN}/studio/#attention">Open Studio</a> and tap "Posted" when it's up.</p></div>`;
  const text = `Time to post on ${nets}\n\n${post.media.map(m => mediaUrl(m) + '?download=' + encodeURIComponent(m)).join('\n')}\n\nCaption:\n${post.text || ''}\n\n${ORIGIN}/studio/#attention`;
  await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Vorvo Studio <noreply@vorvoservices.com>', to: [email], subject: `Time to post: ${nets}`, html, text }),
  }).then(async r => { if (!r.ok) console.error('[social] reminder email failed', r.status, await r.text()); })
    .catch(e => console.error('[social] reminder email failed', e));
}

async function sendPost(post) {
  post.media = post.media || [];
  const ds = await sb('GET', `social_deliveries?post_id=eq.${post.id}&status=in.(pending,failed)&select=id,url,social_channels(id,type,name,config)`);
  const reminded = [];
  for (const d of ds) {
    const ch = d.social_channels;
    let patch;
    try {
      const r = ch.type === 'reminder' ? { reminder: true } : await PUBLISHERS[ch.type](ch, post, d.url);
      if (r && r.pending) patch = { status: 'pending', url: r.pending, error: null };
      else if (r && r.reminder) { patch = { status: 'reminder', error: null };
        reminded.push(NET_NAMES[ch.config?.network] || NET_NAMES[ch.type] || ch.name || 'your apps'); }
      else patch = { status: 'sent', url: r || null, error: null, sent_at: nowIso() };
    } catch (e) { patch = { status: 'failed', error: String(e.message || e).slice(0, 500) }; }
    await sb('PATCH', `social_deliveries?id=eq.${d.id}`, patch);
  }
  if (reminded.length) await emailReminder(post, reminded);
  if (!(await recompute(post.id))) // something is still processing (Instagram video): check again next tick
    await sb('PATCH', `social_posts?id=eq.${post.id}`, { status: 'scheduled', scheduled_at: new Date(Date.now() + 60e3).toISOString(), updated_at: nowIso() });
}

// Publishes due posts. Each post is claimed with a conditional update, so overlapping ticks never double-post.
async function tick(budgetMs = 15000) {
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
  // Housekeeping: drop expired OAuth states.
  await sb('DELETE', `social_settings?key=like.oauth:*&value->>exp=lt.${Date.now()}`).catch(() => {});
  return sent;
}

async function savePost(b, postId) {
  const text = String(b.text || '').trim();
  const media = (Array.isArray(b.media) ? b.media : []).map(m => String(m).replace(/[^\w.-]/g, '')).slice(0, 10);
  const action = b.action || 'schedule';
  let channelIds = (Array.isArray(b.channel_ids) ? b.channel_ids : []).map(Number).filter(Number.isFinite);
  if (!text && !media.length) throw new HttpError('Write something or add a photo or video');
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
  const tt = cleanTtOptions(b.tiktok);
  if (tt) await sb('POST', 'social_settings', { key: `tt:${postId}`, value: tt }, 'resolution=merge-duplicates');
  const fresh = channelIds.filter(c => !done.has(c));
  if (fresh.length) await sb('POST', 'social_deliveries', fresh.map(c => ({ post_id: postId, channel_id: c, status: 'pending' })));
  else if (status === 'scheduled') await recompute(postId);
  return postId;
}

async function state() {
  const sel = 'id,text,media,status,scheduled_at,created_at,updated_at,social_deliveries(id,channel_id,status,url,error,sent_at)';
  const [chans, open, sent, settings, notify] = await Promise.all([
    sb('GET', 'social_channels?select=*&order=id'),
    sb('GET', `social_posts?status=neq.sent&select=${sel}`),
    sb('GET', `social_posts?status=eq.sent&select=${sel}&order=updated_at.desc&limit=300`),
    sb('GET', 'social_settings?key=eq.schedule&select=value'),
    notifySettings(),
  ]);
  const byId = Object.fromEntries(chans.map(c => [c.id, publicChannel(c)]));
  const posts = [...open, ...sent].map(p => ({
    id: p.id, text: p.text, media: p.media, status: p.status, scheduled_at: p.scheduled_at,
    created_at: p.created_at, updated_at: p.updated_at,
    deliveries: p.social_deliveries.filter(d => byId[d.channel_id]).map(d => ({
      ...d, url: d.url && /^https?:/.test(d.url) ? d.url : null, channel: byId[d.channel_id] })),
  }));
  return { channels: Object.values(byId), posts, now: nowIso(),
           providers: Object.fromEntries(OAUTH_TYPES.map(p => [p, providerReady(p)])),
           settings: { slots: ['09:00', '12:30', '17:00'], days: [0, 1, 2, 3, 4, 5, 6], ...(settings[0]?.value || {}), notify_email: notify.email || '' } };
}

// ---------------------------------------------------------------- router
export default async function handler(req) {
  try {
    if (!KEY) throw new HttpError('SUPABASE_SERVICE_ROLE_KEY is not configured', 500);
    const url = new URL(req.url);
    const a = url.searchParams.get('a') || '';
    const id = url.searchParams.get('id');
    const m = req.method;

    // OAuth redirect back from YouTube / Instagram / TikTok (public; validated by the one-time state).
    if (a === 'oauth-callback' && m === 'GET') return await oauthCallback(url);

    // Scheduler pinger: POST ?a=tick with Authorization: Bearer SOCIAL_CRON_SECRET
    const who = await requireAdmin(req);
    if (a === 'tick') return json({ ok: true, sent: await tick() });
    if (who.cron) throw new HttpError('Forbidden', 403);

    const body = async () => { try { return await req.json(); } catch { return {}; } };

    if (a === 'state' && m === 'GET') return json(await state());
    if (a === 'tiktok-creator' && m === 'GET' && id) return json(await creatorInfo(id));
    if (a === 'oauth-start' && m === 'POST') return json({ url: await oauthStart(url.searchParams.get('p')) });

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

    // Signed upload URL: the browser uploads photos/videos straight to Supabase Storage (no size cap from Vercel).
    if (a === 'upload-url' && m === 'POST') {
      const b = await body();
      const ext = MEDIA_TYPES[b.type];
      if (!ext) throw new HttpError('Use JPEG, PNG, GIF, WebP, MP4, MOV or WebM files');
      const name = crypto.randomUUID().replace(/-/g, '').slice(0, 20) + ext;
      const r = await fetch(`${SB}/storage/v1/object/upload/sign/${BUCKET}/${name}`, {
        method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.url) throw new HttpError(`Could not create upload link: ${j.message || r.status}`, 500);
      return json({ name, token: new URL(j.url, SB).searchParams.get('token') });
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
      if (m === 'DELETE') { await sb('DELETE', `social_posts?id=eq.${pid}`); await sb('DELETE', `social_settings?key=eq.tt:${pid}`).catch(() => {}); return json({ ok: true }); }
    }
    if ((a === 'now' || a === 'retry') && m === 'POST' && id) {
      const pid = Number(id);
      await sb('PATCH', `social_deliveries?post_id=eq.${pid}&status=eq.failed`, { status: 'pending', error: null, url: null });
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
      if (typeof b.notify_email === 'string') {
        const email = b.notify_email.trim();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError('That email address does not look right');
        await sb('POST', 'social_settings', { key: 'notify', value: { email } }, 'resolution=merge-duplicates');
      }
      return json({ ok: true });
    }
    if (a === 'test-email' && m === 'POST') {
      if (!process.env.RESEND_KEY) throw new HttpError('Email is not configured (RESEND_KEY missing)', 500);
      await emailReminder({ text: 'This is a test reminder from Vorvo Studio.', media: [] }, ['Instagram', 'TikTok']);
      return json({ ok: true, to: (await notifySettings()).email });
    }

    throw new HttpError('Not found', 404);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[social]', e);
    return json({ error: e.message || 'Server error' }, status);
  }
}
