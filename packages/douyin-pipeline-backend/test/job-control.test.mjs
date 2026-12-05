import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient, CollectorError } from '../src/collector.mjs';
import { ImportService } from '../src/importService.mjs';
import { startServer } from '../src/server.mjs';

const NOW = Date.parse('2026-11-18T00:00:00Z');
const video = id => ({ videoId: id, title: '作品', publishedAt: '2026-11-17T00:00:00Z', authorProfile: { id: 'author', handle: 'handle', name: '作者' }, stats: { diggCount: 60, commentCount: 1 } });
const comment = id => ({ id: `c-${id}`, text: '评论', publishedAt: '2026-11-17T01:00:00Z', replies: 0 });
function setup(t, override = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'job-control-'));
  const db = openDb(dataDir), calls = { details: [], comments: [], replies: [], closed: [], search: 0, sync: [] };
  const collector = {
    async getDetail(id) { calls.details.push(id); return video(id); },
    async collectComments(id) { calls.comments.push(id); return { comments: [comment(id)], sessionId: `s-${id}`, flags: [] }; },
    async collectReplies(session, id, parent) { calls.replies.push(parent); return { replies: [comment(parent)], flags: [] }; },
    async closeSession(ids) { calls.closed.push(...ids); },
    async searchVideos() { calls.search++; return { items: [video('10001'), video('10002')], flags: [] }; },
    ...override,
  };
  const config = { dataDir, collector: { maxWorksPerKeyword: 20, maxCommentsWithReplies: 5 }, filters: { publishedWithinDays: 15, minDiggCount: 50 }, server: { port: 0 } };
  const sync = { async afterJob(id) { calls.sync.push(id); } };
  const runner = new Runner({ db, collector, config, bitableSync: sync, now: () => NOW, log: { warn() {} } });
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { db, collector, runner, config, calls, sync, dataDir };
}

test('queued pause and resume retain the same job and cannot schedule duplicate work', async t => {
  const { runner, db, calls } = setup(t);
  const { jobId } = runner.startLinkImport(['10001']);
  assert.equal(runner.control(jobId, 'pause').status, 'paused');
  await runner.idle(); assert.equal(calls.details.length, 0);
  assert.equal(runner.control(jobId, 'resume').job_id, jobId);
  assert.throws(() => runner.control(jobId, 'resume'), { status: 409 });
  await runner.idle(); assert.deepEqual(calls.details, ['10001']);
  assert.equal(db.listJobs().length, 1); assert.equal(db.getJob(jobId).status, 'success');
});

test('pause in current comments saves data, closes session and resumes without recounting or replaying completed works', async t => {
  const { runner, db, collector, calls, dataDir } = setup(t);
  let jobId, first = true;
  const collect = collector.collectComments;
  collector.collectComments = async id => {
    const result = await collect(id);
    if (id === '10002' && first) { first = false; assert.equal(runner.control(jobId, 'pause').status, 'pausing'); }
    return result;
  };
  ({ jobId } = runner.startLinkImport(['10001', '10002', '10003']));
  await runner.idle();
  assert.equal(db.getJob(jobId).status, 'paused'); assert.equal(db.getJob(jobId).comments_collected, 2);
  assert.equal(db.getJob(jobId).works_kept, 2); assert.deepEqual(calls.closed, ['s-10001', 's-10002']);
  assert.equal(calls.sync.length, 0);
  assert.throws(() => runner.deleteJob(jobId), { status: 409 });
  runner.control(jobId, 'resume'); await runner.idle();
  const result = db.getJob(jobId);
  assert.equal(result.status, 'success'); assert.equal(result.works_kept, 3); assert.equal(result.comments_collected, 3);
  assert.deepEqual(calls.details, ['10001', '10002', '10003']);
  assert.deepEqual(calls.comments, ['10001', '10002', '10002', '10003']);
  const events = readdirSync(join(dataDir, 'raw')).flatMap(file => readFileSync(join(dataDir, 'raw', file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.ok(events.some(e => e.kind === 'job_paused' && e.status === 'paused'));
});

test('terminate wins over a pending pause and no further request or automatic sync is scheduled', async t => {
  const { runner, db, collector, calls } = setup(t); let jobId;
  collector.getDetail = async id => {
    calls.details.push(id); runner.control(jobId, 'pause');
    assert.equal(runner.control(jobId, 'terminate').status, 'terminating');
    assert.throws(() => runner.control(jobId, 'resume'), { status: 409 }); return video(id);
  };
  ({ jobId } = runner.startLinkImport(['10001', '10002'])); await runner.idle();
  assert.equal(db.getJob(jobId).status, 'terminated'); assert.ok(db.getJob(jobId).finished_at);
  assert.deepEqual(calls.details, ['10001']); assert.equal(calls.comments.length, 0); assert.equal(calls.sync.length, 0);
  assert.equal(db.getWork('10001').collection_status, 'terminated');
  assert.deepEqual(runner.deleteJob(jobId), { deleted: true, jobId });
  assert.equal(db.getJob(jobId), null); assert.equal(db.countWorks(), 1);
});

test('queued terminate is terminal immediately and a deleted queued closure does not execute later', async t => {
  const { runner, db, calls } = setup(t);
  const { jobId } = runner.startLinkImport(['10001']);
  const stopped = runner.control(jobId, 'terminate');
  assert.equal(stopped.status, 'terminated'); assert.ok(stopped.finished_at);
  runner.deleteJob(jobId); await runner.idle();
  assert.equal(calls.details.length, 0); assert.equal(db.listJobs().length, 0);
});

test('global provider pause remains independent of job recovery and legacy jobs cannot pretend to resume', async t => {
  const { runner, db, collector, calls } = setup(t);
  collector.getDetail = async () => { throw new CollectorError('login_required'); };
  const { jobId } = runner.startLinkImport(['10001']); await runner.idle();
  assert.equal(db.getJob(jobId).status, 'blocked');
  assert.throws(() => runner.control(jobId, 'resume'), { code: 'global_collection_paused', status: 409 });
  assert.equal(runner.status().reason, 'login_required');
  runner.resume(); collector.getDetail = async id => video(id);
  runner.control(jobId, 'resume'); await runner.idle(); assert.equal(db.getJob(jobId).works_kept, 1);
  const old = db.insertJob('refresh', 'old', 'interrupted', { scope: 'all' });
  assert.throws(() => runner.control(old, 'resume'), { code: 'checkpoint_unavailable', status: 409 });
  assert.equal(calls.comments.length, 1);
});

test('paused job survives reconstruction, freezes targets and reference time, and resumes explicitly', async t => {
  const { runner, db, collector, config, calls } = setup(t); let jobId;
  collector.searchVideos = async () => {
    calls.search++; runner.control(jobId, 'pause'); return { items: [video('10001')], flags: [], control: 'job_paused' };
  };
  ({ jobId } = runner.startKeywordSearch('测试').jobs[0]); await runner.idle();
  assert.equal(db.getJob(jobId).status, 'paused'); assert.deepEqual(db.getJob(jobId).checkpoint.targets, ['10001']);
  assert.equal(db.recoverInterruptedJobs(), 0);
  config.filters.minDiggCount = 10000;
  const restored = new Runner({ db, collector, config, now: () => NOW + 90 * 86400000, log: { warn() {} } });
  await restored.idle(); assert.equal(calls.details.length, 0);
  restored.control(jobId, 'resume'); await restored.idle();
  assert.equal(calls.search, 1); assert.equal(db.getJob(jobId).params.referenceTime, NOW);
  assert.equal(db.getJob(jobId).works_kept, 1); assert.match(db.getJob(jobId).incomplete_flags, /search_interrupted_by_pause/);
});

test('shutdown interrupts, preserves counters and can resume the same job after a new worker starts', async t => {
  const { runner, db, collector, config } = setup(t); let first = true;
  const collect = collector.collectComments;
  collector.collectComments = async id => { const result = await collect(id); if (first) { first = false; runner.pause('shutdown'); } return result; };
  const { jobId } = runner.startLinkImport(['10001']); await runner.idle();
  assert.equal(db.getJob(jobId).status, 'interrupted'); assert.equal(db.getJob(jobId).comments_collected, 1);
  const restored = new Runner({ db, collector, config, log: { warn() {} } });
  restored.control(jobId, 'resume'); await restored.idle();
  assert.equal(db.getJob(jobId).comments_collected, 1); assert.equal(db.getJob(jobId).works_kept, 1);
});

test('actual page guard stops after the returned page and allows cleanup without re-pairing', async t => {
  const instance = new CollectorClient({ commentsMaxPages: 3, requestDelayMs: 0 });
  instance.pairToken = 'synthetic';
  const { db, config } = setup(t);
  const runner = new Runner({ db, collector: instance, config, now: () => NOW, log: { warn() {} } });
  let jobId, pages = 0; const closed = [];
  instance.read = async body => {
    if (body.kind === 'detail') return { video: video(body.id), sessionId: 'detail-session' };
    pages++; runner.control(jobId, 'pause');
    return { items: [comment(body.id)], sessionId: 'comments-session', hasMore: true };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { assert.match(String(url), /\/v1\/explore\/close$/); closed.push(...JSON.parse(init.body).sessionIds); return new Response('{}'); };
  instance.cfg.baseUrl = 'http://127.0.0.1:1';
  try {
    ({ jobId } = runner.startLinkImport(['10001'])); await runner.idle();
    assert.equal(pages, 1); assert.equal(db.getJob(jobId).status, 'paused');
    assert.equal(db.listComments('10001').length, 1); assert.deepEqual(closed, ['detail-session', 'comments-session']);
    assert.equal(runner.status().paused, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('deleting a committed import preserves data and tombstones the batch without allowing repeat commit', async t => {
  const { runner, db } = setup(t);
  const artifact = { kind: 'bitable', filename: '测试表', source: { url: 'https://test.feishu.cn/base/testapp?table=tbl1', appToken: 'testapp', tableId: 'tbl1' },
    columns: [{ key: 'id', label: '作品ID', type: 1 }], rawRows: [{ rowNumber: 1, recordId: 'rec1', cells: { id: { kind: 'text', value: '10001' } } }] };
  const service = new ImportService({ db, runner, bitable: { async readSource() { return artifact; } } });
  const preview = await service.bitablePreview({ url: artifact.source.url, mapping: { workId: 'id' } });
  const { jobId } = service.commit(preview.id); await runner.idle();
  runner.deleteJob(jobId);
  assert.equal(db.getJob(jobId), null); assert.equal(db.countWorks(), 1); assert.equal(db.listComments('10001').length, 1);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM job_items WHERE job_id=?').get(jobId).n, 0);
  assert.equal(service.get(preview.id).jobDeleted, true); assert.equal(service.get(preview.id).jobId, undefined);
  db.db.prepare('UPDATE import_batches SET expires_at=? WHERE id=?').run(new Date(0).toISOString(), preview.id);
  assert.throws(() => service.commit(preview.id), { code: 'import_job_deleted', status: 409 });
  assert.equal(service.getWritebackSource(preview.id).rawRows[0].recordId, 'rec1');
  await assert.rejects(service.remap(preview.id, { mapping: { workId: 'id' } }), { code: 'import_job_deleted' });
});

test('terminal jobs cannot be deleted during their active synchronization hook', async t => {
  const { runner, db, sync } = setup(t); let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  sync.afterJob = async () => { entered(); await new Promise(resolve => { release = resolve; }); };
  const { jobId } = runner.startLinkImport(['10001']); await started;
  assert.equal(db.getJob(jobId).status, 'success'); assert.throws(() => runner.deleteJob(jobId), { code: 'job_busy' });
  release(); await runner.idle(); assert.equal(runner.deleteJob(jobId).deleted, true);
});

test('HTTP control routes preserve response contracts, state validation and deleted task 404', async t => {
  const { runner, db, config } = setup(t);
  const server = startServer({ config, db, runner, bitableSync: { enabled: () => false }, log: { log() {} } });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const { jobId } = runner.startLinkImport(['10001']); runner.control(jobId, 'pause'); await runner.idle();
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(`${base}/jobs/${jobId}`, { method: 'DELETE' })).status, 409);
    assert.equal((await post(`/jobs/${jobId}/resume`, { extra: true })).status, 400);
    const terminated = await post(`/jobs/${jobId}/terminate`);
    assert.equal((await terminated.json()).job.status, 'terminated');
    const deleted = await fetch(`${base}/jobs/${jobId}`, { method: 'DELETE' }); assert.deepEqual(await deleted.json(), { deleted: true, jobId });
    assert.equal((await fetch(`${base}/jobs/${jobId}`)).status, 404);
    assert.equal((await post(`/jobs/${jobId}/pause`)).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('terminate during the paused event-log tail settles immediately instead of sticking in terminating', async t => {
  const { runner, db, collector } = setup(t); let jobId, tailControl;
  const originalFinish = db.finishJob;
  db.finishJob = (id, patch) => {
    originalFinish(id, patch);
    if (patch.status === 'paused') queueMicrotask(() => { tailControl = runner.control(id, 'terminate'); });
  };
  collector.getDetail = async id => { runner.control(jobId, 'pause'); return video(id); };
  ({ jobId } = runner.startLinkImport(['10001'])); await runner.idle();
  assert.equal(tailControl.status, 'terminated'); assert.equal(db.getJob(jobId).status, 'terminated');
  assert.ok(db.getJob(jobId).finished_at); assert.equal(runner.deleteJob(jobId).deleted, true);
});

test('pause during initial search throttle leaves discovery unfrozen and resume makes the first search', async t => {
  const { db, config } = setup(t);
  const collector = new CollectorClient({ baseUrl: 'http://127.0.0.1:1', requestDelayMs: 80, searchMaxPages: 1, commentsMaxPages: 1 });
  collector.pairToken = 'synthetic'; collector.lastCallAt = Date.now();
  const runner = new Runner({ db, collector, config, now: () => NOW, log: { warn() {} } });
  const requests = [], originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/v1\/explore\/read$/);
    const body = JSON.parse(init.body); requests.push(body.kind);
    return new Response(JSON.stringify(body.kind === 'videos' ? { items: [video('10001')], hasMore: false }
      : body.kind === 'detail' ? { video: video('10001') } : { items: [], hasMore: false }));
  };
  try {
    const { jobId } = runner.startKeywordSearch('测试').jobs[0];
    const pause = setTimeout(() => runner.control(jobId, 'pause'), 10);
    await runner.idle(); clearTimeout(pause);
    assert.equal(db.getJob(jobId).status, 'paused'); assert.equal(db.getJob(jobId).checkpoint.targets, null);
    assert.equal(requests.length, 0);
    runner.control(jobId, 'resume'); await runner.idle();
    assert.deepEqual(requests, ['videos', 'detail', 'comments']); assert.equal(db.getJob(jobId).works_kept, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('restart preserves persisted termination intent and labels unconfirmed session cleanup', async t => {
  const { runner, db } = setup(t);
  const { jobId } = runner.startLinkImport(['10001']);
  runner.control(jobId, 'pause'); await runner.idle();
  db.upsertWork(video('10001'), { source: 'internal' });
  db.recordJobItem(jobId, '10001', { status: 'paused', workId: '10001' });
  db.setWorkCollection('10001', { status: 'paused', flags: ['collection_in_progress'], jobId });
  db.transitionJob(jobId, ['paused'], 'terminating');
  assert.equal(db.recoverInterruptedJobs(), 1);
  const restored = db.getJob(jobId);
  assert.equal(restored.status, 'terminated'); assert.equal(restored.error_code, 'process_interrupted');
  assert.match(restored.incomplete_flags, /session_cleanup_unconfirmed/);
  assert.equal(restored.items[0].status, 'terminated'); assert.equal(db.getWork('10001').collection_status, 'terminated');
  assert.throws(() => runner.control(jobId, 'resume'), { status: 409 });
});
