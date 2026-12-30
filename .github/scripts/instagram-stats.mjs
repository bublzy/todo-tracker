// Снимок статистики страницы Instagram -> instagram-<аккаунт>.json (ветка data).
// Запускается из .github/workflows/instagram-stats.yml. Официальный API: Instagram API with Instagram Login.
// Нужен секрет с долгим ключом страницы (IG_TOKEN). Ключ живёт 60 дней, скрипт пробует продлить его сам.
// Использование: node instagram-stats.mjs <аккаунт> <папка ветки data>
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const TOKEN = process.env.IG_TOKEN, [ACCOUNT, DIR = '.'] = process.argv.slice(2);
const HOST = 'https://graph.instagram.com', VER = 'v27.0', KEEP_FULL_DAYS = 14;
const RAW = `https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY || 'bublzy/todo-tracker'}/data/`;
if (!ACCOUNT) { console.error('не указан аккаунт'); process.exit(1); }
if (!TOKEN) { console.log(`::warning::Ключ для ${ACCOUNT} не задан, пропускаю`); process.exit(0); }

async function api(path, params = {}) {
  const u = new URL(HOST + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('access_token', TOKEN);
  const r = await fetch(u), j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${path}: HTTP ${r.status} ${String(j.error?.message || '').replaceAll(TOKEN, '***')}`), { code: j.error?.code });
  return j;
}
const OUT = join(DIR, `instagram-${ACCOUNT}.json`);
const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
const known = new Map((prev.videos || []).map(v => [v.id, v]));

const me = await api(`/${VER}/me`, { fields: 'user_id,username,name,followers_count,media_count,profile_picture_url' });
if (me.username !== ACCOUNT) throw new Error(`ключ от другой страницы: ${me.username} вместо ${ACCOUNT}`);

const media = [];
let after = '';
for (let page = 0; page < 10; page++) {
  const p = await api(`/${VER}/me/media`, { fields: 'id,caption,media_type,permalink,thumbnail_url,timestamp,like_count,comments_count', limit: 50, ...(after ? { after } : {}) });
  media.push(...(p.data || []));
  after = p.paging?.next ? p.paging.cursors?.after : '';
  if (!after) break;
}

// показатели по одному: если какой-то недоступен, остальные всё равно придут
const METRICS = { views: 'views', reach: 'reach', saved: 'saved', shares: 'shares', ig_reels_avg_watch_time: 'avgWatch' };
async function insights(id) {
  const out = {}, put = d => { for (const m of d.data || []) { const v = m.values?.[0]?.value ?? m.total_value?.value; if (v != null) out[METRICS[m.name]] = v; } };
  try { put(await api(`/${VER}/${id}/insights`, { metric: Object.keys(METRICS).join(',') })); }
  catch (e) {
    if (e.code === 190) throw e;                            // ключ недействителен
    for (const m of Object.keys(METRICS)) await api(`/${VER}/${id}/insights`, { metric: m }).then(put).catch(x => console.log(`  ${id} ${m}: ${x.message}`));
  }
  if (out.avgWatch != null) out.avgWatch = Math.round(out.avgWatch / 100) / 10;      // мс -> секунды
  return out;
}
async function saveThumb(url, file) {
  try { const r = await fetch(url); if (!r.ok) return ''; mkdirSync(join(DIR, 'thumbs'), { recursive: true }); writeFileSync(join(DIR, file), Buffer.from(await r.arrayBuffer())); return RAW + file; }
  catch { return ''; }
}

const videos = [];
for (const m of media) {
  if (m.media_type !== 'VIDEO') continue;
  const id = /\/(?:reel|p|tv)\/([\w-]+)/.exec(m.permalink || '')?.[1]; if (!id) continue;
  const old = known.get(id) || {}, x = await insights(m.id);
  const line = (m.caption || '').split('\n')[0].replace(/\s*#[\p{L}\p{N}_]+/gu, '').trim();
  videos.push({
    ...old, id,
    title: old.title || (line.length > 90 ? line.slice(0, 88).replace(/\s+\S*$/, '') + '…' : line) || 'Без подписи',
    published: new Date(m.timestamp).toISOString(),
    thumb: old.thumb || (m.thumbnail_url ? await saveThumb(m.thumbnail_url, `thumbs/${id}.jpg`) : ''),
    views: x.views ?? old.views ?? 0,
    likes: m.like_count ?? old.likes ?? null, comments: m.comments_count ?? old.comments ?? null,
    reach: x.reach ?? old.reach ?? null, saved: x.saved ?? old.saved ?? null, shares: x.shares ?? old.shares ?? null, avgWatch: x.avgWatch ?? old.avgWatch ?? null,
  });
}
videos.sort((a, b) => b.published.localeCompare(a.published));

const now = new Date().toISOString(), views = videos.reduce((s, v) => s + v.views, 0);
const snap = { ts: now, views, subs: me.followers_count ?? null, videos: videos.length, v: Object.fromEntries(videos.map(v => [v.id, v.views])) };
const cutoff = Date.now() - KEEP_FULL_DAYS * 86400000, old = new Map(), recent = [];
for (const s of [...(prev.history || []), snap]) (new Date(s.ts).getTime() >= cutoff) ? recent.push(s) : old.set(s.ts.slice(0, 10), s);

// срок ключа: 60 дней. Старше суток его можно продлить; пробуем через сутки после появления, потом когда остаётся меньше 50 дней.
// key — начало хеша, по нему видно, что ключ в секрете заменили; сам ключ в данные не попадает.
const DAY = 86400000, key = createHash('sha256').update(TOKEN).digest('hex').slice(0, 8);
let auth = prev.auth?.key === key ? prev.auth : { key, since: now, expires: new Date(Date.now() + 59 * DAY).toISOString() };
const left = (new Date(auth.expires) - Date.now()) / DAY, age = (Date.now() - new Date(auth.since)) / DAY;
if (auth.renews !== false && age >= 1 && (!auth.renews || left < 50)) {
  try {
    const r = await api('/refresh_access_token', { grant_type: 'ig_refresh_token' });
    if (r.access_token === TOKEN) { auth = { ...auth, renews: true, expires: new Date(Date.now() + r.expires_in * 1000).toISOString() }; console.log('ключ продлён на 60 дней'); }
    else { if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${r.access_token}`);
      auth = { ...auth, renews: false }; console.log('::warning::при продлении Meta выдаёт новый ключ, записать его в секрет отсюда нельзя: ключ нужно заменить вручную до ' + auth.expires.slice(0, 10)); }
  } catch (e) { console.log('продлить ключ не удалось: ' + e.message); }
}

writeFileSync(OUT, JSON.stringify({
  version: 2, source: 'api', updated: now, auth,
  channel: { id: ACCOUNT, title: prev.channel?.title || me.name || ACCOUNT, handle: '@' + ACCOUNT, thumb: prev.channel?.thumb || (me.profile_picture_url ? await saveThumb(me.profile_picture_url, `thumbs/ig-${ACCOUNT}.jpg`) : ''),
    views, subs: snap.subs, videos: videos.length },
  videos, history: [...old.values(), ...recent].sort((a, b) => a.ts.localeCompare(b.ts)),
}, null, 1) + '\n');
console.log(`${ACCOUNT}: ${views} просмотров, ${snap.subs ?? '—'} подписчиков, ${videos.length} роликов`);
