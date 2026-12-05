import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollectorClient, CollectorError } from '../src/collector.mjs';
import { Runner } from '../src/runner.mjs';
import { openDb } from '../src/db.mjs';

const NOW = Date.parse('2026-11-18T00:00:00Z');
const video = (id = '10001') => ({
  id: `explore:${id}`, videoId: id, url: `https://www.douyin.com/video/${id}`,
  publishedAt: '2026-11-17T00:00:00Z', title: '面部提升',
  authorProfile: { id: 'author-1', handle: 'account-1', name: '账号一' },
  stats: { diggCount: 60, commentCount: 1 },
});
const comment = id => ({ id, text: '原始评论', publishedAt: '2026-11-17T01:00:00Z', replies: 0 });

function setup(t, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'douyin-recovery-test-'));
  const db = openDb(dataDir);
  const calls = { search: 0, details: [], comments: [] };
  const collector = {
    async getDetail(id) { calls.details.push(id); return video(id); },
    async searchVideos() { calls.search += 1; return { items: [video()], flags: [] }; },
    async collectComments(id) { calls.comments.push(id); return { comments: [comment('c1')], sessionId: 's', flags: [] }; },
    async collectReplies() { return { replies: [], flags: [] }; },
    async closeSession() {}, ...overrides,
  };
  const config = { dataDir, filters: { publishedWithinDays: 15, minDiggCount: 50 },
    collector: { maxWorksPerKeyword: 30, maxCommentsWithReplies: 50 } };
  const runner = new Runner({ db, collector, config, now: () => NOW, log: { warn() {} } });
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { db, collector, runner, calls, config };
}

// The collector keeps pairing sessions in memory only, so a collector restart
// invalidates every token the pipeline still holds. The client must re-pair
// by itself instead of failing the job and pausing the whole queue.
test('a stale pairing token is refreshed and the same read is replayed', async (t) => {
  const requests = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = String(url);
    requests.push(target);
    if (target.endsWith('/v1/pairing-code')) return new Response(JSON.stringify({ code: '12345678' }), { status: 200 });
    if (target.endsWith('/v1/pair')) return new Response(JSON.stringify({ token: 'fresh-token' }), { status: 200 });
    if (target.endsWith('/v1/explore/read')) {
      reads += 1;
      // The first read carries the token the collector no longer knows.
      if (reads === 1) return new Response(JSON.stringify({ error: 'not_paired' }), { status: 401 });
      return new Response(JSON.stringify({ items: [video()], hasMore: false }), { status: 200 });
    }
    throw new Error(`unexpected request ${target}`);
  });
  const instance = new CollectorClient({ baseUrl: 'http://127.0.0.1:4765', requestDelayMs: 0 });
  instance.pairToken = 'stale-token';
  const result = await instance.read({ kind: 'videos', query: '面部提升' });
  assert.equal(result.items.length, 1);
  assert.equal(instance.pairToken, 'fresh-token');
  assert.deepEqual(requests, [
    'http://127.0.0.1:4765/v1/explore/read',
    'http://127.0.0.1:4765/v1/pairing-code',
    'http://127.0.0.1:4765/v1/pair',
    'http://127.0.0.1:4765/v1/explore/read',
  ]);
});

// A collector that keeps rejecting the token is a real failure: it must not
// loop forever, and the operator still needs to see it.
test('a collector that keeps rejecting the token fails once without looping', async (t) => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/pairing-code')) return new Response(JSON.stringify({ code: '12345678' }), { status: 200 });
    if (target.endsWith('/v1/pair')) return new Response(JSON.stringify({ token: 'fresh-token' }), { status: 200 });
    reads += 1;
    return new Response(JSON.stringify({ error: 'not_paired' }), { status: 401 });
  });
  const instance = new CollectorClient({ baseUrl: 'http://127.0.0.1:4765', requestDelayMs: 0 });
  instance.pairToken = 'stale-token';
  await assert.rejects(instance.read({ kind: 'videos', query: '面部提升' }), { code: 'not_paired' });
  assert.equal(reads, 2, 'one original read plus exactly one replay');
  assert.equal(instance.pairToken, null);
});

// A collector that refuses to pair must not be reported as a stale token, and
// an unreachable collector must keep its own failure shape.
test('an unpairable collector is reported as not_paired and an unreachable one keeps its own error', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/explore/read')) return new Response(JSON.stringify({ error: 'not_paired' }), { status: 401 });
    if (target.endsWith('/v1/pairing-code')) return new Response(JSON.stringify({ error: 'pairing_code_local_only' }), { status: 403 });
    return new Response(JSON.stringify({ error: 'not_paired' }), { status: 401 });
  });
  const instance = new CollectorClient({ baseUrl: 'http://127.0.0.1:4765', requestDelayMs: 0 });
  instance.pairToken = 'stale-token';
  await assert.rejects(instance.read({ kind: 'videos', query: '面部提升' }), { code: 'not_paired' });

  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  const offline = new CollectorClient({ baseUrl: 'http://127.0.0.1:4765', requestDelayMs: 0 });
  await assert.rejects(offline.read({ kind: 'videos', query: '面部提升' }), (error) => !(error instanceof CollectorError) || error.code !== 'not_paired');
});

// A blocked search that never discovered a target must stay resumable as a
// fresh search: an empty frozen target set carries no information.
test('a keyword search blocked before discovery resumes by searching again', async (t) => {
  let blocked = true;
  const { runner, db, collector, calls } = setup(t, {
    async searchVideos() {
      calls.search += 1;
      if (blocked) return { items: [], flags: ['search_not_paired'], blocked: 'not_paired' };
      return { items: [video()], flags: [] };
    },
  });
  const { jobId } = runner.startKeywordSearch('面部提升').jobs[0];
  await runner.idle();
  const failed = db.getJob(jobId);
  assert.equal(failed.status, 'blocked');
  assert.equal(failed.error_code, 'not_paired');
  assert.deepEqual(failed.checkpoint.targets, [], 'the blocked search froze an empty target set');
  assert.equal(db.getCollectionPause(), 'not_paired');

  runner.resume();
  blocked = false;
  runner.control(jobId, 'resume');
  await runner.idle();
  const resumed = db.getJob(jobId);
  assert.equal(calls.search, 2, 'resuming must search again instead of reusing the empty target set');
  assert.equal(resumed.works_kept, 1);
  assert.deepEqual(calls.details, ['10001']);
  // Flags accumulate as a job's history by design, so the recovered job still
  // reports partial. What matters is that it is no longer blocked and that the
  // work was actually collected.
  assert.equal(resumed.status, 'partial');
  assert.notEqual(resumed.status, 'blocked');
  assert.equal(resumed.error_code, null);
});

// A search that really ran and found nothing must not be repeated: its empty
// result is a finished answer, not a missing one.
test('a completed search that found nothing is not searched again', async (t) => {
  const { runner, db, calls } = setup(t, {
    async searchVideos() { calls.search += 1; return { items: [], flags: [] }; },
  });
  const { jobId } = runner.startKeywordSearch('没有结果').jobs[0];
  await runner.idle();
  assert.equal(db.getJob(jobId).status, 'success');
  assert.deepEqual(db.getJob(jobId).checkpoint.targets, []);
  assert.equal(calls.search, 1);
});

// The discriminator between "search again" and "collect what was found": a
// blocked search that already discovered targets must keep them, because
// re-searching would discard real observations and could return a different
// result set.
test('a blocked search that already found targets keeps them instead of searching again', async (t) => {
  let blocked = true;
  const { runner, db, collector, calls } = setup(t, {
    async searchVideos() {
      calls.search += 1;
      if (blocked) return { items: [video()], flags: ['search_verification_required'], blocked: 'verification_required' };
      return { items: [video()], flags: [] };
    },
  });
  const { jobId } = runner.startKeywordSearch('面部提升').jobs[0];
  await runner.idle();
  const failed = db.getJob(jobId);
  assert.equal(failed.status, 'blocked');
  assert.deepEqual(failed.checkpoint.targets, ['10001'], 'discovered targets must stay frozen');

  runner.resume();
  blocked = false;
  runner.control(jobId, 'resume');
  await runner.idle();
  assert.equal(calls.search, 1, 'a search that found targets must not be repeated');
  assert.deepEqual(calls.details, ['10001'], 'the frozen target must be collected');
  assert.equal(db.getJob(jobId).works_kept, 1);
});
