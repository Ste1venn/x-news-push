import fs from 'node:fs';
const state = JSON.parse(process.env.X_STORAGE_STATE || '{}');
const cookies = (state.cookies || []).filter(c => c.domain === '.x.com' || c.domain === 'x.com');
const cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
const ct0 = cookies.find(c => c.name === 'ct0')?.value || '';
const req = JSON.parse(fs.readFileSync('home_latest_body.json', 'utf8'));
const res = await fetch(req.url, {
  method: 'POST',
  headers: {
    'authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
    'x-csrf-token': ct0,
    'content-type': 'application/json',
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-client-language': 'zh-cn',
    'referer': 'https://x.com/',
    'accept-language': 'zh-CN',
    'timezone': 'Asia/Shanghai',
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'cookie': cookie,
  },
  body: req.body,
  redirect: 'manual',
});
const t = await res.text();
console.log('graphql status', res.status, 'len', t.length, 'ranked_following', /ranked_following/.test(t), 'head', t.slice(0, 160).replace(/\n/g, ' '));
