import test from 'node:test';
import assert from 'node:assert/strict';
import { publishedWithinDays, passesSearchFilter, passesDetailRecheck } from '../src/filters.mjs';
import { parseWorkLinks } from '../src/linkParser.mjs';

const NOW = Date.parse('2026-11-18T04:00:00Z');
const config = { publishedWithinDays: 15, minDiggCount: 50 };
const item = (date, likes) => ({ publishedAt: date, stats: { diggCount: likes } });

test('external filtering uses an inclusive fixed 15 day window and 50 likes', () => {
  assert.equal(passesDetailRecheck(item('2026-11-03T04:00:00Z', 50), config, NOW), true);
  assert.equal(passesDetailRecheck(item('2026-11-03T03:59:59Z', 50), config, NOW), false);
  assert.equal(passesDetailRecheck(item('2026-11-18T04:00:01Z', 500), config, NOW), false);
  assert.equal(passesDetailRecheck(item('2026-11-18T04:00:00Z', 49), config, NOW), false);
  assert.equal(passesDetailRecheck(item(null, 99), config, NOW), false);
  assert.equal(passesDetailRecheck(item('not-a-date', 99), config, NOW), false);
  assert.equal(passesDetailRecheck(item('2026-11-17T00:00:00Z', null), config, NOW), false);
  assert.equal(passesSearchFilter(item(null, 99), config, NOW).ok, true);
  assert.equal(publishedWithinDays(null, 15, NOW), 'unknown');
});

test('batch links preserve duplicates and reject forged arbitrary hosts without fetching', async () => {
  const calls = [];
  const result = await parseWorkLinks([
    'https://www.douyin.com/video/123456789', '123456789',
    '分享 https://www.douyin.com/note/987654321，',
    'https://evil.example/video/123456789', 'https://www.douyin.com.evil.example/video/123456789',
    'https://user@www.douyin.com/video/123456789', 'https://www.douyin.com:4567/video/123456789',
  ], { fetchImpl: async (...args) => { calls.push(args); throw new Error('must not fetch'); } });
  assert.deepEqual([...result.ids.keys()], ['123456789', '987654321']);
  assert.equal(result.entries[1].duplicate, true);
  assert.equal(result.errors.length, 4);
  assert.equal(calls.length, 0);
});

test('short links validate each redirect before fetching the next hop', async () => {
  const calls = [];
  const bad = await parseWorkLinks(['https://v.douyin.com/abc/'], { fetchImpl: async (url, options) => {
    calls.push(url); assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
  } });
  assert.equal(bad.errors.length, 1);
  assert.deepEqual(calls, ['https://v.douyin.com/abc/']);
  const good = await parseWorkLinks(['https://v.douyin.com/abc/'], { fetchImpl: async () =>
    new Response(null, { status: 302, headers: { location: 'https://www.douyin.com/video/123456789' } }) });
  assert.deepEqual([...good.ids.keys()], ['123456789']);
});

test('redirect loops are bounded', async () => {
  let calls = 0;
  const result = await parseWorkLinks(['https://v.douyin.com/loop/'], { fetchImpl: async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: '/loop/' } });
  } });
  assert.equal(calls, 6);
  assert.equal(result.errors.length, 1);
});

test('unavailable short-link HTML cannot import an unrelated recommended work', async () => {
  const result = await parseWorkLinks(['https://v.douyin.com/expired/'], { fetchImpl: async () =>
    new Response('<h1>作品已失效</h1><a href="https://www.douyin.com/video/987654321">猜你喜欢</a>',
      { status: 200, headers: { 'content-type': 'text/html' } }) });
  assert.equal(result.ids.size, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].reason, /未跳转至可确认的作品地址/);
});
