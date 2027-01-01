import fs from 'node:fs';

const WEBHOOK = process.env.ORBIPIN_WEBHOOK_URL || '';
const FW_KEY = process.env.FIREWORKS_API_KEY || '';
const FW_MODEL = process.env.FIREWORKS_MODEL || 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const STORAGE = process.env.X_STORAGE_STATE || '';
const CACHE_FILE = process.env.SUMMARY_CACHE || 'summaries.json';
const BODY_FILE = process.env.X_GRAPHQL_BODY || new URL('./home_foryou_body.json', import.meta.url).pathname;

const BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const log = (...a) => console.log(new Date().toISOString(), ...a);
const clean = (s, n = 600) =>
  String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function buildCookie(storage) {
  const cookies = (storage.cookies || []).filter((c) => c.domain === '.x.com' || c.domain === 'x.com');
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const ct0 = cookies.find((c) => c.name === 'ct0')?.value || '';
  return { cookie, ct0 };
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
  let lastErr = '';
  let blocked = false;
  const backoff = [3000, 6000, 12000, 24000];
  for (let attempt = 1; attempt <= 5; attempt++) {
    blocked = false;
    try {
      const res = await fetch(req.url, { method: 'POST', headers, body: req.body, redirect: 'manual' });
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

function parseTimeline(j) {
  const instr = j?.data?.home?.home_timeline_urt?.instructions || [];
  const entries = instr.flatMap((i) => i.entries || []);
  const out = [];
  for (const e of entries) {
    const ic = e?.content?.itemContent;
    if (!ic || ic.__typename !== 'TimelineTweet') continue;
    if (e.content.promotedMetadata || ic.promotedMetadata) continue;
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
  // dedupe by id, newest first
  const seen = new Set();
  const items = [];
  for (const x of out) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    items.push(x);
  }
  items.sort((a, b) => b.at - a.at);
  return items.slice(0, 20);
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
    if (cache[it.id]) it.summary = cache[it.id];
    else if (it.text.length <= 24) {
      it.summary = it.text;
      cache[it.id] = it.summary;
    } else need.push(it);
  }
  if (need.length && FW_KEY) {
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
            content: JSON.stringify(need.slice(0, 20).map((x) => ({ id: x.id, author: x.author, text: x.text.slice(0, 500) }))),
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
      let parsedCount = 0;
      if (a >= 0 && b > a) {
        const parsed = JSON.parse(content.slice(a, b + 1));
        const ids = new Set(need.map((x) => x.id));
        for (const o of parsed) {
          const id = String(o?.id || '');
          const s = clean(o?.summary, 60);
          if (id && s && ids.has(id)) {
            cache[id] = s;
            parsedCount++;
          }
        }
      }
      log('summarized', parsedCount, 'of', need.length);
    } catch (e) {
      log('summarize failed:', String(e).slice(0, 200));
    }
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
  const j = await fetchTimeline(storage);
  const items = parseTimeline(j);
  log('timeline items', items.length, items[0] ? `newest ${new Date(items[0].at).toISOString()}` : '');
  if (!items.length) {
    console.error('no items parsed from timeline (shape changed?)');
    process.exit(1);
  }
  await summarize(items);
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
