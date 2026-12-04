import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureFingerprint,
  expandShortLink,
  fetchVideoInfo,
  getPlayUrl,
  pickBiliLink,
  resolveLink,
  videoDetailCaption
} from '../src/features/bilibili-api.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const video = { code: 0, data: { bvid: 'BV1iFnb6tE5V', cid: 42, title: '测试视频', duration: 10, owner: { name: 'UP' } } };

test('B站元信息和播放请求复用匿名指纹，不需要登录Cookie', async (t) => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/finger/spi')) return json({ code: 0, data: { b_3: 'anonymous3', b_4: 'anonymous4' } });
    assert.equal(options.headers.Cookie, 'buvid3=anonymous3; buvid4=anonymous4');
    reads++;
    return url.includes('/playurl') ? json({ code: 0, data: { quality: 16, durl: [{ url: 'https://cdn.example/video.mp4', size: 100 }] } }) : json(video);
  });
  await ensureFingerprint({ force: true });
  const info = await fetchVideoInfo('https://www.bilibili.com/video/BV1iFnb6tE5V');
  assert.equal(info.ok, true);
  assert.equal(info.cid, 42);
  assert.equal((await getPlayUrl(info.bvid, info.cid)).ok, true);
  assert.equal(reads, 2);
});

for (const persistent of [false, true]) test(`B站412刷新匿名指纹最多一次（持续拒绝=${persistent}）`, async (t) => {
  let fingerprints = 0; let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/finger/spi')) return json({ code: 0, data: { b_3: `fp${++fingerprints}` } });
    reads++;
    assert.equal(options.headers.Cookie, `buvid3=fp${fingerprints}`);
    return persistent || reads === 1 ? json({ code: -412 }, 412) : json(video);
  });
  await ensureFingerprint({ force: true });
  const result = await fetchVideoInfo('https://www.bilibili.com/video/BV1iFnb6tE5V');
  assert.equal(result.ok, !persistent);
  assert.equal(reads, 2);
  assert.equal(fingerprints, 2);
  if (persistent) assert.match(result.error, /HTTP 412/);
});

test('匿名指纹暂不可用时仍尝试公开视频接口', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => url.includes('/finger/spi') ? json({}, 503) : json(video));
  const fresh = await import('../src/features/bilibili-api.js?without-fingerprint');
  assert.equal((await fresh.fetchVideoInfo('https://www.bilibili.com/video/BV1iFnb6tE5V')).ok, true);
});

test('卡片详情缺失统计明确标未知，真实0值仍显示0', () => {
  const text = videoDetailCaption({ title: '标题', author: 'UP', bvid: 'BV1iFnb6tE5V', stats: { view: 0, like: 32123 } });
  assert.match(text, /播放：0 \| 弹幕：未知/);
  assert.match(text, /点赞：3.2万 \| 投币：未知/);
  assert.match(text, /https:\/\/www.bilibili.com\/video\/BV1iFnb6tE5V/);
});

test('pickBiliLink 支持 bili2233.cn 等官方短链与裸链并拒绝仿冒域名', () => {
  assert.equal(pickBiliLink('看看这个 https://bili2233.cn/uY8ivYj太好笑了'), 'https://bili2233.cn/uY8ivYj');
  assert.equal(pickBiliLink('推荐 bili2233.cn/J4aGZ3E 给你们'), 'https://bili2233.cn/J4aGZ3E');
  assert.equal(pickBiliLink('旧短链 https://acg.tv/av170001'), 'https://acg.tv/av170001');
  assert.equal(pickBiliLink('https://evilbili2233.cn/uY8ivYj'), '');
  assert.equal(pickBiliLink('https://evil.example/?ref=b23.tv/abc'), '');
});

test('expandShortLink 与 resolveLink 支持 bili2233.cn 展开且不请求非白名单主机', async (t) => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    if (url === 'https://bili2233.cn/uY8ivYj') {
      return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1t916ztESz?p=2' } });
    }
    if (url === 'https://bili2233.cn/twohop') {
      return new Response(null, { status: 302, headers: { location: 'https://b23.tv/step2' } });
    }
    if (url === 'https://b23.tv/step2') {
      return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1rJ1izNE7y' } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const resolved = await resolveLink('https://bili2233.cn/uY8ivYj');
  assert.equal(resolved.kind, 'video');
  assert.equal(resolved.bvid, 'BV1t916ztESz');
  assert.equal(resolved.page, 2);
  assert.equal(resolved.expanded, true);

  const twoHop = await resolveLink('https://bili2233.cn/twohop');
  assert.equal(twoHop.kind, 'video');
  assert.equal(twoHop.bvid, 'BV1rJ1izNE7y');

  const untouched = await expandShortLink('https://evil.example/?redirect=b23.tv/abc');
  assert.deepEqual(untouched, { ok: true, url: 'https://evil.example/?redirect=b23.tv/abc', expanded: false });
  assert.deepEqual(requested, [
    'https://bili2233.cn/uY8ivYj',
    'https://bili2233.cn/twohop',
    'https://b23.tv/step2'
  ]);
});
