import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollectorClient, CollectorError } from '../src/collector.mjs';
import { Runner } from '../src/runner.mjs';
import { openDb } from '../src/db.mjs';
import { startScheduler } from '../src/scheduler.mjs';
import { acquireWorkerLock } from '../src/workerLock.mjs';
import { createReport, getReport } from '../src/reports.mjs';

const NOW = Date.parse('2026-11-18T04:00:00Z');
const video = (id = '123456789', extra = {}) => ({
  id: `explore:${id}`, videoId: id, url: `https://www.douyin.com/video/${id}`,
  publishedAt: '2026-11-17T04:00:00Z', title: '面部提升',
  authorProfile: { id: 'author-1', handle: 'account-1', name: '账号一' },
  stats: { diggCount: 60, commentCount: 2 }, ...extra,
});
const comment = (id = 'c1', extra = {}) => ({ id, text: '原始评论', publishedAt: '2026-11-17T05:00:00Z', likes: 2, replies: 0, ...extra });
function setup(t, overrides = {}, collectorConfig = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'douyin-runner-test-'));
  const db = openDb(dataDir);
  const calls = [];
  const collector = {
    async getDetail(id) { calls.push(id); return video(id); },
    async searchVideos() { return { items: [video()], flags: [] }; },
    async collectComments() { return { comments: [comment()], sessionId: 'session', flags: [] }; },
    async collectReplies() { return { replies: [], flags: [] }; },
    async closeSession() {}, ...overrides,
  };
  const config = { dataDir, filters: { publishedWithinDays: 15, minDiggCount: 50 },
    collector: { maxWorksPerKeyword: 30, maxCommentsWithReplies: 50, ...collectorConfig } };
  const runner = new Runner({ db, collector, config, now: () => NOW, log: { warn() {} } });
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { db, collector, runner, calls, config };
}
function client(responses, cfg = {}) {
  const instance = new CollectorClient({ searchMaxPages: 3, commentsMaxPages: 3, repliesMaxPagesPerComment: 3, ...cfg });
  const reads = [], closed = [];
  instance.read = async (body) => { reads.push(body); const next = responses.shift(); if (next instanceof Error) throw next; return next; };
  instance.closeSession = async (ids) => { closed.push(ids); };
  return { instance, reads, closed };
}

test('pagination keeps earlier data and labels errors, budget limits and upstream stops', async () => {
  const { instance, reads, closed } = client([
    { sessionId: 's', items: [video()], hasMore: true }, new CollectorError('network_failed'),
  ]);
  const result = await instance.searchVideos('面提');
  assert.equal(result.items.length, 1);
  assert.ok(result.flags.includes('search_network_failed'));
  assert.equal(result.complete, false);
  assert.equal(reads[1].sessionId, 's');
  assert.deepEqual(closed, [['s']]);
  const budget = client([{ sessionId: 's', items: [comment()], hasMore: true }], { commentsMaxPages: 1 });
  assert.ok((await budget.instance.collectComments('123456789')).flags.includes('comments_page_budget_exhausted'));
  const offTopic = client([{ sessionId: 's', items: [video()], hasMore: true, offTopic: true }]);
  assert.ok((await offTopic.instance.searchVideos('面提')).flags.includes('search_off_topic_stop'));
});

test('mid-page login failure retains observations and carries a blocking reason', async () => {
  const { instance } = client([
    { sessionId: 's', items: [comment()], hasMore: true }, new CollectorError('login_required'),
  ]);
  const result = await instance.collectComments('123456789');
  assert.equal(result.comments.length, 1);
  assert.equal(result.blocked, 'login_required');
  assert.equal(result.sessionId, 's');
});

test('same comments can be refreshed without counting updates as new', async (t) => {
  const { runner, db } = setup(t);
  const first = await runner.runLinkImport(['123456789']);
  assert.equal(first.comments_collected, 1);
  const second = await runner.runRefresh({ scope: 'all' });
  assert.equal(second.comments_collected, 0);
  assert.equal(second.works_kept, 1);
  assert.equal(db.listComments('123456789').length, 1);
  assert.equal(second.status, 'success');
});

test('reply selection caps and failed replies propagate to job and work coverage', async (t) => {
  const { runner, db } = setup(t, {
    async collectComments() { return { comments: [comment('c1', { replies: 1 }), comment('c2', { replies: 1 })], sessionId: 's', flags: [] }; },
    async collectReplies() { throw new CollectorError('network_failed'); },
  }, { maxCommentsWithReplies: 1 });
  const result = await runner.runLinkImport(['123456789']);
  assert.equal(result.status, 'partial');
  assert.match(result.incomplete_flags, /reply_targets_budget_exhausted/);
  assert.match(result.incomplete_flags, /replies_network_failed/);
  assert.equal(db.getWork('123456789').collection_status, 'partial');
});

test('blocked comment collection saves partial data and stops all queued jobs until explicit resume', async (t) => {
  const { runner, db, calls, collector } = setup(t, {
    async collectComments() { return { comments: [comment()], sessionId: 's', flags: ['comments_login_required'], blocked: 'login_required' }; },
  });
  const a = runner.startLinkImport(['123456789', '123456790']);
  const b = runner.startLinkImport(['123456791']);
  await runner.idle();
  assert.deepEqual(calls, ['123456789']);
  assert.equal(db.listComments('123456789').length, 1);
  assert.equal(db.getJob(a.jobId).status, 'blocked');
  assert.equal(db.getJob(b.jobId).status, 'blocked');
  assert.equal(runner.status().paused, true);
  runner.resume();
  collector.collectComments = async () => ({ comments: [], sessionId: 's', flags: [] });
  const c = await runner.runLinkImport(['123456791']);
  assert.equal(c.status, 'success');
  assert.deepEqual(calls, ['123456789', '123456791']);
});

test('external details always recheck likes/time while internal imports bypass that rule', async (t) => {
  const { runner, db } = setup(t, { async getDetail(id) { return video(id, { publishedAt: null, stats: { diggCount: 49 } }); } });
  const result = await runner.runKeywordSearch('面提');
  assert.equal(result.jobs[0].works_kept, 0);
  assert.equal(result.jobs[0].status, 'partial');
  assert.equal(db.countWorks(), 0);
  const imported = await runner.runLinkImport(['123456789']);
  assert.equal(imported.works_kept, 1);
});

test('refresh all traverses more than 500 works without skipping updated records', async (t) => {
  const { runner, db, calls } = setup(t, { async collectComments() { return { comments: [], sessionId: 's', flags: [] }; } });
  db.transaction(() => { for (let i = 10000; i < 10501; i++) db.upsertWork(video(String(i)), { source: i % 2 ? 'internal' : 'external' }); });
  const result = await runner.runRefresh({ scope: 'all' });
  assert.equal(result.works_kept, 501);
  assert.equal(new Set(calls).size, 501);
  assert.equal(result.status, 'success');
});

test('invalid and duplicate batch links remain individually visible', async (t) => {
  const { runner, db } = setup(t);
  const result = await runner.runLinkImport(['123456789', '123456789', 'bad input']);
  assert.equal(result.status, 'partial');
  assert.equal(result.works_kept, 1);
  assert.equal(result.items.filter(row => row.error === 'duplicate_link').length, 1);
  assert.equal(result.items.filter(row => row.status === 'failed').length, 1);
  assert.deepEqual(result.params.links, ['123456789', '123456789', 'bad input']);
  assert.equal(db.countWorks(), 1);
});

test('scheduler does not overlap long-running ticks or run collection while paused', async () => {
  let release; let refreshes = 0;
  const runner = { status: () => ({ paused: false }), async runRefresh() { refreshes++; await new Promise(resolve => { release = resolve; }); } };
  const scheduler = startScheduler({ config: { schedule: { enabled: true, refreshEveryHours: 1, keywordSearchAt: [] }, bitable: {} }, runner, bitableSync: null });
  try {
    const pending = scheduler.tick();
    await scheduler.tick();
    assert.equal(refreshes, 1);
    release(); await pending;
    runner.status = () => ({ paused: true });
    await scheduler.tick();
    assert.equal(refreshes, 1);
  } finally { scheduler.stop(); }
});

test('provider pause survives rebuilding the worker and requires explicit resume', async (t) => {
  const { runner, db, collector, config, calls } = setup(t, {
    async getDetail() { throw new CollectorError('verification_required'); },
  });
  await runner.runLinkImport(['123456789']);
  assert.equal(db.getCollectionPause(), 'verification_required');
  const restarted = new Runner({ db, collector, config, log: { warn() {} } });
  const paused = await restarted.runLinkImport(['123456790']);
  assert.equal(paused.status, 'blocked');
  assert.equal(restarted.status().reason, 'verification_required');
  assert.equal(calls.length, 0);
  restarted.resume();
  assert.equal(db.getCollectionPause(), null);
});

test('worker lock rejects live owners, recovers proven-dead owners and removes only its own token', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-lock-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, '.pipeline-worker.lock');
  const release = acquireWorkerLock(dir);
  assert.throws(() => acquireWorkerLock(dir), { code: 'worker_already_running' });
  release();
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, JSON.stringify({ pid: 987654, token: 'previous' }));
  const next = acquireWorkerLock(dir, { isProcessAlive: () => false });
  const mine = JSON.parse(readFileSync(lock, 'utf8'));
  assert.notEqual(mine.token, 'previous');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'replacement-owner' }));
  next();
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'replacement-owner');
});

test('unknown publisher fields and possible provider truncation remain explicit', async (t) => {
  const { runner, db } = setup(t, {
    async getDetail(id) { return video(id, { title: '长'.repeat(500), authorProfile: null }); },
    async collectComments() { return { comments: [comment('c1', { text: '评'.repeat(3000) })], sessionId: 's', flags: [] }; },
  });
  const result = await runner.runLinkImport(['123456789']);
  assert.equal(result.status, 'partial');
  const flags = db.getWork('123456789').incomplete_flags;
  assert.ok(flags.includes('author_id_missing'));
  assert.ok(flags.includes('author_handle_missing'));
  assert.ok(flags.includes('provider_caption_may_be_truncated'));
  assert.ok(flags.includes('provider_comment_may_be_truncated'));
});

test('pause during an active batch cannot report pending works as successful', async (t) => {
  const { runner, collector } = setup(t);
  collector.collectComments = async () => {
    runner.pause('shutdown');
    return { comments: [], sessionId: 's', flags: [] };
  };
  const result = await runner.runLinkImport(['123456789', '123456790']);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.works_kept, 1);
  assert.ok(result.items.some(item => item.status === 'interrupted'));
});

const DDR_BLOCKING_CODES = [
  'session_rejected', 'rate_limited', 'browser_reconnect_required', 'browser_import_failed',
  'direct_session_missing', 'account_mismatch', 'videos_read_disabled',
];

test('comments missing time or content are saved but never marked complete', async (t) => {
  const { runner, db } = setup(t, {
    async collectComments() { return { comments: [comment('missing-time', { publishedAt: null }),
      comment('missing-content', { text: null }), comment('invalid-time', { publishedAt: 'invalid' })], sessionId: 's', flags: [] }; },
  });
  const result = await runner.runLinkImport(['123456789']);
  assert.equal(result.status, 'partial');
  assert.match(result.incomplete_flags, /comment_time_missing/);
  assert.match(result.incomplete_flags, /comment_content_missing/);
  assert.match(result.incomplete_flags, /comment_time_invalid/);
  assert.equal(db.listComments('123456789').length, 3);
  assert.equal(db.getWork('123456789').collection_status, 'partial');
});

test('real DDR authentication, identity, permission and rate-limit errors pause all subsequent jobs', async (t) => {
  for (const code of DDR_BLOCKING_CODES) await t.test(code, async (sub) => {
    let requests = 0;
    const { runner, db } = setup(sub, {
      async getDetail() { requests++; throw new CollectorError(code); },
    });
    const first = runner.startLinkImport(['123456789', '123456790']);
    const queued = runner.startLinkImport(['123456791']);
    await runner.idle();
    assert.equal(requests, 1);
    assert.equal(db.getJob(first.jobId).status, 'blocked');
    assert.equal(db.getJob(queued.jobId).status, 'blocked');
    assert.equal(db.getCollectionPause(), code);
    assert.equal(runner.status().reason, code);
  });
});

test('real DDR blocking errors after a comment page preserve data and the exact reason', async (t) => {
  for (const code of DDR_BLOCKING_CODES) await t.test(code, async (sub) => {
    const pages = client([
      { sessionId: 's', items: [comment()], hasMore: true }, new CollectorError(code),
    ]);
    const { runner, db, calls } = setup(sub, {
      collectComments: (id) => pages.instance.collectComments(id),
    });
    const first = runner.startLinkImport(['123456789', '123456790']);
    const queued = runner.startLinkImport(['123456791']);
    await runner.idle();
    assert.deepEqual(calls, ['123456789']);
    assert.equal(db.listComments('123456789').length, 1);
    assert.equal(db.getJob(first.jobId).status, 'blocked');
    assert.equal(db.getJob(first.jobId).error_code, code);
    assert.equal(db.getJob(queued.jobId).status, 'blocked');
    assert.equal(db.getCollectionPause(), code);
    assert.equal(db.getWork('123456789').collection_status, 'blocked');
  });
});

test('pause during detail prevents comments and replies while persisting obtained detail', async (t) => {
  const { runner, collector, db } = setup(t);
  let commentRequests = 0, replyRequests = 0;
  collector.getDetail = async (id) => { runner.pause('shutdown'); return video(id); };
  collector.collectComments = async () => { commentRequests++; return { comments: [comment('c1', { replies: 1 })] }; };
  collector.collectReplies = async () => { replyRequests++; return { replies: [] }; };
  const result = await runner.runLinkImport(['123456789']);
  assert.equal(commentRequests, 0);
  assert.equal(replyRequests, 0);
  assert.equal(result.status, 'interrupted');
  assert.equal(db.getWork('123456789').collection_status, 'interrupted');
  assert.equal(result.works_kept, 1);
});

test('per-page guard stops pagination immediately after a manual pause and keeps its first page', async (t) => {
  const instance = new CollectorClient({ commentsMaxPages: 5 });
  let requests = 0, runner;
  instance.read = async () => {
    requests++;
    runner.pause('shutdown');
    return { sessionId: 's', items: [comment()], hasMore: true };
  };
  const context = setup(t, {
    setReadGuard: (guard) => instance.setReadGuard(guard),
    collectComments: (id) => instance.collectComments(id),
  });
  runner = context.runner;
  const result = await runner.runLinkImport(['123456789']);
  assert.equal(requests, 1);
  assert.equal(result.status, 'interrupted');
  assert.equal(context.db.listComments('123456789').length, 1);
});

test('session cleanup after not_paired never performs a new pairing request', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ error: 'not_paired' }), { status: 401, headers: { 'content-type': 'application/json' } });
  });
  const instance = new CollectorClient({ baseUrl: 'http://127.0.0.1:4765', requestDelayMs: 0 });
  instance.pairToken = 'synthetic-test-token';
  await assert.rejects(instance.read({ kind: 'detail', id: '123456789' }), { code: 'not_paired' });
  assert.equal(instance.pairToken, null);
  // The read may re-pair to recover a stale token, but cleanup must never
  // pair: it would resume a collector that is intentionally paused.
  const beforeCleanup = requests.length;
  await instance.closeSession(['s']);
  assert.deepEqual(requests.slice(beforeCleanup), [], 'cleanup must not issue any request');
  assert.ok(!requests.slice(beforeCleanup).some(url => url.includes('/v1/pair')));
});

test('refresh exposes running coverage and job item before detail and throughout comments', async (t) => {
  const { runner, collector, db } = setup(t);
  db.upsertWork(video(), { source: 'internal' });
  db.setWorkCollection('123456789', { status: 'success', flags: [] });
  let releaseDetail, releaseComments, detailStarted, commentsStarted;
  const detailReady = new Promise(resolve => { detailStarted = resolve; });
  const commentsReady = new Promise(resolve => { commentsStarted = resolve; });
  collector.getDetail = async (id) => {
    detailStarted();
    await new Promise(resolve => { releaseDetail = resolve; });
    return video(id);
  };
  collector.collectComments = async () => {
    commentsStarted();
    await new Promise(resolve => { releaseComments = resolve; });
    return { comments: [], sessionId: 's', flags: [] };
  };
  const { jobId } = runner.startRefresh({ scope: 'internal' });
  await detailReady;
  assert.equal(db.getWork('123456789').collection_status, 'running');
  assert.deepEqual(db.getWork('123456789').incomplete_flags, ['collection_in_progress']);
  assert.equal(db.getWork('123456789').collection_job_id, jobId);
  assert.equal(db.getJob(jobId).items[0].status, 'running');
  const beforeDetail = createReport(db);
  assert.equal(beforeDetail.quality.statuses.success, 0);
  assert.equal(beforeDetail.works[0].collection_status, 'running');
  releaseDetail();
  await commentsReady;
  assert.equal(db.getWork('123456789').collection_status, 'running');
  const duringComments = createReport(db);
  assert.equal(duringComments.quality.statuses.success, 0);
  assert.ok(duringComments.quality.flags.some(flag => flag.code === 'collection_in_progress'));
  releaseComments();
  await runner.idle();
  assert.equal(db.getWork('123456789').collection_status, 'success');
  assert.equal(getReport(db, duringComments.id).works[0].collection_status, 'running');
});
