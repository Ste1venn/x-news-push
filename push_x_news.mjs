import { chromium } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import fs from 'node:fs';

chromium.use(stealth());

const WEBHOOK = process.env.ORBIPIN_WEBHOOK_URL || '';
const FW_KEY = process.env.FIREWORKS_API_KEY || '';
const FW_MODEL = process.env.FIREWORKS_MODEL || 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const STORAGE = process.env.X_STORAGE_STATE || '';
const CACHE_FILE = process.env.SUMMARY_CACHE || 'summaries.json';
const TAB = process.env.X_TAB || '正在关注';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const clean = (s, n = 600) =>
  String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function parseTime(txt, nowMs) {
  const t = String(txt || '').trim();
  if (!t) return nowMs;
  if (/^(刚刚|now)$/i.test(t)) return nowMs;
  let m = t.match(/^(\d+)\s*(秒|分钟|小时|天|周)$/);
  if (m) {
    const mult = { 秒: 1000, 分钟: 60000, 小时: 3600000, 天: 86400000, 周: 7 * 86400000 }[m[2]];
    return nowMs - Number(m[1]) * mult;
  }
  m = t.match(/^(\d+)\s*(s|m|h|d)$/i);
  if (m) {
    const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
    return nowMs - Number(m[1]) * mult;
  }
  m = t.match(/^(\d+)月(\d+)日$/);
  if (m) {
    const now = new Date(nowMs);
    const d = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]));
    if (d.getTime() > nowMs) d.setFullYear(now.getFullYear() - 1);
    return d.getTime();
  }
  const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  m = t.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d+)$/);
  if (m) {
    const now = new Date(nowMs);
    const d = new Date(now.getFullYear(), months[m[1]], Number(m[2]));
    if (d.getTime() > nowMs) d.setFullYear(now.getFullYear() - 1);
    return d.getTime();
  }
  return nowMs;
}

async function waitChallenge(page, maxMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const t = await page.title().catch(() => '');
    const body = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 200) : '')).catch(() => '');
    if (!/请稍候|安全验证|Just a moment|Attention Required|Verifying you are human/i.test(t + ' ' + body)) return;
    await page.waitForTimeout(2000);
  }
}

async function scrape() {
  const state = JSON.parse(STORAGE);
  const headless = process.env.HEADLESS !== '0';
  const browser = await chromium.launch({
    headless,
    channel: 'chromium',
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  try {
    const ctx = await browser.newContext({
      storageState: state,
      viewport: { width: 1280, height: 1400 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    const page = await ctx.newPage();
    const resp = await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitChallenge(page);
    await page.waitForTimeout(4000);
    const url = page.url();
    log('page', resp ? resp.status() : 0, url, JSON.stringify((await page.title()).slice(0, 60)), 'articles:', await page.evaluate(() => document.querySelectorAll('article').length));
    if (/login|i\/flow/i.test(url)) throw new Error('x_login_required: ' + url);
    await page.evaluate((tabName) => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((e) => e.innerText.trim() === tabName);
      if (tab) tab.click();
    }, TAB);
    try {
      await page.waitForSelector('article', { timeout: 15000 });
    } catch {}
    await page.waitForTimeout(3000);
    const postArticles = await page.evaluate(() => document.querySelectorAll('article').length);
    if (!postArticles) {
      const body = (await page.evaluate(() => document.body.innerText || '')).replace(/\s+/g, ' ').slice(0, 300);
      log('no articles after tab click; body:', body);
    }
    const collect = () =>
      page.evaluate(() => {
        const out = [];
        for (const art of document.querySelectorAll('article')) {
          const link = art.querySelector('a[href*="/status/"]');
          const href = link ? link.getAttribute('href') : '';
          const m = href.match(/\/status\/(\d+)/);
          if (!m) continue;
          const lines = art.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
          const hi = lines.findIndex((s) => s.startsWith('@'));
          if (hi < 0) continue;
          const handle = lines[hi];
          let author = hi > 0 ? lines[hi - 1] : '';
          if (/已转帖|reposted/i.test(author)) author = handle;
          const timeText = lines[hi + 1] || '';
          const dirs = [...art.querySelectorAll('[dir="auto"]')].map((e) => e.innerText.trim()).filter(Boolean);
          const text = dirs.slice().sort((a, b) => b.length - a.length)[0] || '';
          out.push({
            id: m[1],
            url: 'https://x.com' + href.split('?')[0],
            author,
            handle,
            timeText,
            text,
            isAd: /^(广告|Promoted)$/i.test(timeText) || lines.includes('广告'),
          });
        }
        return out;
      });
    const map = new Map();
    const add = (arr) => {
      for (const x of arr) if (x.id && !map.has(x.id)) map.set(x.id, x);
    };
    add(await collect());
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => window.scrollBy(0, 1800));
      await page.waitForTimeout(2500);
      add(await collect());
    }
    return [...map.values()];
  } finally {
    await browser.close();
  }
}

function buildItems(raw, nowMs) {
  const seen = new Set();
  const items = [];
  for (const x of raw) {
    if (x.isAd) continue;
    const id = clean(x.id, 40);
    const url = String(x.url || '');
    if (!id || !/^https:\/\/x\.com\/[^/]+\/status\/\d+/.test(url)) continue;
    const text = clean(x.text);
    if (text.length < 6) continue;
    const handle = clean(x.handle, 40);
    const author = clean(x.author).replace(/\S+@\S+\.\S+/g, '').replace(/^[·\s]+|[·\s]+$/g, '').replace(/\s+/g, ' ').slice(0, 80);
    if (!author || text === author || text === handle) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, author, handle, text: text.slice(0, 600), url, at: parseTime(x.timeText, nowMs) });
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
  const nowMs = Date.now();
  const raw = await scrape();
  const items = buildItems(raw, nowMs);
  log('scraped', raw.length, 'raw,', items.length, 'valid items');
  if (!items.length) {
    console.error('no valid items scraped (login wall or DOM change?)');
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
  console.error('FATAL', String(e && e.stack ? e.stack : e).slice(0, 1000));
  process.exit(1);
});
