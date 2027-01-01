import fs from 'node:fs';

const WEBHOOK = process.env.ORBIPIN_WEBHOOK_URL || '';
const FW_KEY = process.env.FIREWORKS_API_KEY || '';
const FW_MODEL = process.env.FIREWORKS_MODEL || 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const STORAGE = process.env.X_STORAGE_STATE || '';
const CACHE_FILE = process.env.SUMMARY_CACHE || 'summaries.json';
const BODY_FILE = process.env.X_GRAPHQL_BODY || new URL('./home_foryou_body.json', import.meta.url).pathname;
const FEED_FILE = process.env.FEED_FILE || 'latest.json';
const MAX_ITEMS = Number(process.env.MAX_ITEMS || 60);
const MAX_PAGES = Number(process.env.MAX_PAGES || 3);

const BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const log = (...a) => console.log(new Date().toISOString(), ...a);
const clean = (s, n = 600) =>
  Array.from(String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, n)
    .join('')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');

function buildCookie(storage) {
  const cookies = (storage.cookies || []).filter((c) => c.domain === '.x.com' || c.domain === 'x.com');
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const ct0 = cookies.find((c) => c.name === 'ct0')?.value || '';
  return { cookie, ct0 };
}

function parseTimeline(j) {
  const instr = j?.data?.home?.home_timeline_urt?.instructions || [];
  const entries = instr.flatMap((i) => i.entries || []);
  const out = [];
  let bottomCursor = null;
  for (const e of entries) {
    const c = e?.content;
    if (c?.__typename === 'TimelineTimelineCursor') {
      if (c.cursor_type === 'Bottom') bottomCursor = c.value || null;
      continue;
    }
    const ic = c?.itemContent;
    if (!ic || ic.__typename !== 'TimelineTweet') continue;
    if (c.promotedMetadata || ic.promotedMetadata) continue;
    const raw = ic.tweet_results?.result;
    if (!raw || raw.__typename === 'TweetTombstone' || raw.__typename === 'TweetUnavailable') continue;
    const t = raw.__typename === 'TweetWithVisibilityResults' ? raw.tweet : raw;
    if (!t || !t.details) continue;
    const u = t.core?.user_results?.result?.core || {};
    const screen = clean(u.screen_name, 40);
    const id = clean(t.rest_id || '', 40);
    if (!screen || !id) continue;
    const text = clean(t.details.full_text || '', 600);
    if (text.length < 6) continue;
    const at = Number(t.details.created_at_ms) || 0;
    out.push({
      id,
      author: clean(u.name || screen, 80),
      handle: '@' + screen,
      text,
      url: `https://x.com/${screen}/status/${id}`,
      at,
    });
  }
  return { items: out, bottomCursor };
}

async function postPage(url, headers, bodyStr) {
  let lastErr = '';
  let blocked = false;
  const backoff = [3000, 6000, 12000, 24000];
  for (let attempt = 1; attempt <= 5; attempt++) {
    blocked = false;
    try {
      const res = await fetch(url, { method: 'POST', headers, body: bodyStr, redirect: 'manual' });
      const txt = await res.text();
      if (res.status === 200 && txt.includes('home_timeline_urt')) {
        return JSON.parse(txt);
      }
      // 403 + HTML page = anti-bot/Cloudflare block on this runner IP; transient, next scheduled run recovers.
      blocked = res.status === 403 && /^\s*</.test(txt);
      lastErr = `status ${res.status} len ${txt.length} ${txt.slice(0, 160)}`;
      log('graphql attempt', attempt, 'failed:', lastErr, blocked ? '(html 403 block)' : '');
    } catch (e) {
      lastErr = String(e).slice(0, 200);
      log('graphql attempt', attempt, 'error:', lastErr);
    }
    if (attempt < 5) await new Promise((r) => setTimeout(r, backoff[attempt - 1]));
  }
  const err = new Error('graphql failed: ' + lastErr);
  err.transientBlock = blocked;
  throw err;
}

async function fetchTimeline(storage) {
  const { cookie, ct0 } = buildCookie(storage);
  const req = JSON.parse(fs.readFileSync(BODY_FILE, 'utf8'));
  const headers = {
    authorization: 'Bearer ' + BEARER,
    'x-csrf-token': ct0,
    'content-type': 'application/json',
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-client-language': 'zh-cn',
    referer: 'https://x.com/',
    'accept-language': 'zh-CN',
    timezone: 'Asia/Shanghai',
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    cookie,
  };
  const all = new Map();
  let cursor = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = JSON.parse(req.body);
    body.variables.cursor = cursor;
    if (page > 1 && all.size) body.variables.seenTweetIds = [...all.keys()].slice(0, 100);
    const j = await postPage(req.url, headers, JSON.stringify(body));
    const { items, bottomCursor } = parseTimeline(j);
    let added = 0;
    for (const it of items) {
      if (!all.has(it.id)) { all.set(it.id, it); added++; }
    }
    log('page', page, 'parsed', items.length, 'new', added, 'total', all.size);
    if (!bottomCursor || !added || all.size >= MAX_ITEMS + 20) break;
    cursor = bottomCursor;
    await new Promise((r) => setTimeout(r, 800));
  }
  return [...all.values()].sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS);
}

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveCache(cache) {
  let keys = Object.keys(cache);
  if (keys.length > 3000) {
    const keep = {};
    for (const k of keys.slice(-3000)) keep[k] = cache[k];
    cache = keep;
  }
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), { mode: 0o600 });
}

async function summarize(items) {
  const cache = loadCache();
  const need = [];
  for (const it of items) {
    if (cache[it.id]) it.summary = clean(cache[it.id], 80);
    else if (it.text.length <= 24) {
      it.summary = it.text;
      cache[it.id] = it.summary;
    } else need.push(it);
  }
  let done = 0;
  if (need.length && FW_KEY) {
    for (let off = 0; off < need.length; off += 20) {
      const batch = need.slice(off, off + 20);
      try {
        const body = {
          model: FW_MODEL,
          messages: [
            {
              role: 'system',
              content:
                '你是新闻摘要助手。把每条 X 帖子浓缩成一句中文要点，最多18个汉字（英文内容也翻译成中文），保留关键主体、公司、数字和动作；去掉 emoji、话题标签、链接和引号；不要以“作者说”开头。严格输出 JSON 数组，每项形如 {"id":"...","summary":"..."}，不要输出其它文字。',
            },
            {
              role: 'user',
              content: JSON.stringify(batch.map((x) => ({ id: x.id, author: x.author, text: x.text.slice(0, 500) }))),
            },
          ],
          max_tokens: 6000,
          temperature: 0.2,
        };
        const res = await fetch('https://api.fireworks.ai/inference/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${FW_KEY}` },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error('fireworks ' + res.status + ' ' + (await res.text()).slice(0, 200));
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || '';
        const a = content.indexOf('[');
        const b = content.lastIndexOf(']');
        if (a >= 0 && b > a) {
          const parsed = JSON.parse(content.slice(a, b + 1));
          const ids = new Set(batch.map((x) => x.id));
          for (const o of parsed) {
            const id = String(o?.id || '');
            const s = clean(o?.summary, 60);
            if (id && s && ids.has(id)) {
              cache[id] = s;
              done++;
            }
          }
        }
      } catch (e) {
        log('summarize failed:', String(e).slice(0, 200));
      }
    }
    log('summarized', done, 'of', need.length);
  }
  for (const it of items) if (!it.summary) it.summary = it.text.slice(0, 34);
  saveCache(cache);
}

async function main() {
  if (!WEBHOOK || !STORAGE) {
    console.error('missing ORBIPIN_WEBHOOK_URL or X_STORAGE_STATE');
    process.exit(2);
  }
  const storage = JSON.parse(STORAGE);
  const nowMs = Date.now();
  const items = await fetchTimeline(storage);
  log('timeline items', items.length, items[0] ? `newest ${new Date(items[0].at).toISOString()}` : '');
  if (!items.length) {
    console.error('no items parsed from timeline (shape changed?)');
    process.exit(1);
  }
  await summarize(items);
  fs.writeFileSync(
    FEED_FILE,
    JSON.stringify({
      fetchedAt: nowMs,
      items: items.map((x) => ({ id: x.id, author: clean(x.author, 80), handle: clean(x.handle, 40), text: clean(x.text, 600), summary: clean(x.summary, 80), url: clean(x.url, 200), at: x.at })),
    }),
  );
  log('wrote', FEED_FILE, items.length, 'items');
  const payload = { run_id: `x-news-gh-${nowMs}`, data: { fetchedAt: nowMs, items } };
  const res = await fetch(WEBHOOK, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'orbipin-bot/1.0' },
    body: JSON.stringify(payload),
  });
  const txt = await res.text();
  log('push', res.status, txt.slice(0, 120));
  if (res.status < 200 || res.status >= 300) process.exit(1);
  log('done', items.slice(0, 3).map((x) => `${x.author}: ${x.summary}`).join(' | '));
}

main().catch((e) => {
  if (e && e.transientBlock) {
    console.warn('SKIP transient 403 block from api.x.com; next scheduled run will retry:', String(e.message).slice(0, 200));
    process.exit(0);
  }
  console.error('FATAL', String(e && e.stack ? e.stack : e).slice(0, 1000));
  process.exit(1);
});
