import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient } from '../src/collector.mjs';
import { ImportService } from '../src/importService.mjs';

const ID = '7312345678901234567';
const OTHER = '7312345678901234568';
const NOW = Date.parse('2026-11-18T04:00:00Z');
const comment = (id, extra = {}) => ({ id, text: '隔离评论', likes: 1, publishedAt: '2026-11-18T03:00:00Z', ...extra });
const video = id => ({ videoId: id, title: '隔离作品', publishedAt: '2026-11-18T01:00:00Z',
  authorProfile: { id: 'fixture-author', name: '作者', handle: 'fixture' }, stats: { diggCount: 60, commentCount: 1 } });
function barrier() {
  let entered, release;
  return { entered: new Promise(resolve => { entered = resolve; }), waiting: new Promise(resolve => { release = resolve; }),
    enter: () => entered(), release: () => release() };
}
function setup(t, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'job-control-review-'));
  const db = openDb(dataDir), calls = [];
  const collector = {
    async getDetail(id) { calls.push(['detail', id]); return video(id); },
    async collectComments(id) { calls.push(['comments', id]); return { comments: [comment('c1')], flags: [], sessionId: 'fixture-session' }; },
    async collectReplies(session, id, root) { calls.push(['replies', id, root]); return { replies: [comment('reply')], flags: [] }; },
    async closeSession() { calls.push(['close']); }, ...overrides,
  };
  const runner = new Runner({ db, collector, config: { dataDir, filters: { minDiggCount: 50, publishedWithinDays: 15 }, collector: { maxCommentsWithReplies: 10 } }, now: () => NOW, log: { warn() {} } });
  t.after(async () => { await runner.idle(); db.close(); rmSync(dataDir, { force: true, recursive: true }); });
  return { db, collector, runner, calls };
}

test('comment transaction rollback cannot leak counters into finally checkpoint or resumed job', async t => {
  const { db, runner } = setup(t);
  const save = db.saveJobCheckpoint;
  let injected = false;
  db.saveJobCheckpoint = (id, checkpoint) => {
    if (!injected && checkpoint.commentsCollected > 0) { injected = true; throw new Error('injected checkpoint failure'); }
    return save(id, checkpoint);
  };
  const { jobId } = runner.startLinkImport([ID]); await runner.idle();
  assert.equal(injected, true);
  assert.equal(db.listComments(ID).length, 0);
  assert.equal(db.getJob(jobId).checkpoint.commentsCollected, 0, 'rolled-back comment count must not be checkpointed by finally');
  assert.equal(db.getJob(jobId).comments_collected, 0);
  db.recoverInterruptedJobs(); runner.control(jobId, 'resume'); await runner.idle();
  assert.equal(db.listComments(ID).length, 1);
  assert.equal(db.getJob(jobId).comments_collected, 1);
});

for (const kind of ['comments', 'detail']) {
  test(`${kind} transaction rejection after checkpoint SQL cannot publish rolled-back counters`, async t => {
    const { db, runner } = setup(t);
    const transaction = db.transaction;
    let injected = false;
    db.transaction = fn => transaction(() => {
      const result = fn();
      const row = db.db.prepare('SELECT works_kept,comments_collected FROM collect_jobs LIMIT 1').get();
      const reached = kind === 'comments' ? row?.comments_collected > 0 : row?.works_kept > 0;
      if (!injected && reached) { injected = true; throw new Error('injected transaction commit rejection'); }
      return result;
    });
    const { jobId } = runner.startLinkImport([ID]); await runner.idle();
    assert.equal(injected, true);
    assert.equal(db.getJob(jobId).comments_collected, 0);
    assert.equal(db.listComments(ID).length, 0);
    if (kind === 'detail') { assert.equal(db.getWork(ID), null); assert.equal(db.getJob(jobId).works_kept, 0); }
    db.recoverInterruptedJobs(); runner.control(jobId, 'resume'); await runner.idle();
    assert.equal(db.getJob(jobId).works_kept, 1);
    assert.equal(db.getJob(jobId).comments_collected, 1);
    assert.equal(db.listComments(ID).length, 1);
  });
}

test('pause accepts inflight comments then blocks replies; resume reuses same job without double counting', async t => {
  const gate = barrier(); let reads = 0;
  const fixture = setup(t, { async collectComments(id) {
    fixture.calls.push(['comments', id]); reads++;
    if (reads === 1) { gate.enter(); await gate.waiting; }
    return { comments: [comment('root', { replies: 1 })], flags: [], sessionId: 'fixture-session' };
  } });
  const { db, runner, calls } = fixture;
  const { jobId } = runner.startLinkImport([ID]); await gate.entered;
  try {
    assert.equal(runner.control(jobId, 'pause').status, 'pausing');
    gate.release(); await runner.idle();
    assert.equal(db.getJob(jobId).status, 'paused'); assert.equal(db.listComments(ID).length, 1);
    assert.equal(calls.filter(c => c[0] === 'replies').length, 0);
    assert.equal(runner.status().paused, false);
    assert.equal(runner.control(jobId, 'resume').job_id, jobId); await runner.idle();
    assert.equal(db.getJob(jobId).status, 'success');
    assert.equal(calls.filter(c => c[0] === 'detail').length, 1);
    assert.equal(db.getJob(jobId).works_kept, 1); assert.equal(db.getJob(jobId).comments_collected, 2);
    assert.equal(db.listComments(ID).length, 2);
  } finally { gate.release(); }
});

test('paused refresh retains its original target set and global resume does not resume it', async t => {
  const gate = barrier(); let first = true;
  const fixture = setup(t, { async getDetail(id) {
    fixture.calls.push(['detail', id]);
    if (first) { first = false; gate.enter(); await gate.waiting; }
    return video(id);
  } });
  const { db, runner, calls } = fixture;
  db.upsertWork(video(ID), { source: 'internal' });
  const { jobId } = runner.startRefresh({ scope: 'all' }); await gate.entered;
  try {
    runner.control(jobId, 'pause'); gate.release(); await runner.idle();
    assert.deepEqual(db.getJob(jobId).checkpoint.targets, [ID]);
    db.upsertWork(video(OTHER), { source: 'internal' });
    runner.pause('verification_required');
    assert.throws(() => runner.control(jobId, 'resume'), { code: 'global_collection_paused' });
    runner.resume(); await runner.idle();
    assert.equal(db.getJob(jobId).status, 'paused');
    runner.control(jobId, 'resume'); await runner.idle();
    assert.equal(calls.some(c => c[1] === OTHER), false);
    assert.equal(db.getJob(jobId).works_found, 1);
  } finally { gate.release(); }
});

test('terminated import deletion leaves an irreversible tombstone but preserves source rows', async t => {
  const { db, runner, calls } = setup(t);
  const rawRows = [{ rowNumber: 1, recordId: 'recFixture', cells: { id: { kind: 'text', value: ID } } }];
  const service = new ImportService({ db, runner, now: () => NOW, fetchImpl: async () => { throw Error('unexpected network'); },
    bitable: { async readSource() { return { kind: 'bitable', columns: [{ key: 'id', label: '作品ID' }], rawRows, source: { appToken: 'appFixture', tableId: 'tblFixture' } }; } } });
  const preview = await service.bitablePreview({});
  const { jobId } = service.commit(preview.id);
  assert.equal(runner.control(jobId, 'terminate').status, 'terminated');
  runner.deleteJob(jobId); await runner.idle();
  assert.equal(calls.length, 0); assert.equal(db.getJob(jobId), null);
  assert.equal(service.get(preview.id).jobDeleted, true);
  assert.equal(service.get(preview.id).jobId, undefined);
  assert.throws(() => service.commit(preview.id), { code: 'import_job_deleted' });
  await assert.rejects(service.remap(preview.id, {}), { code: 'import_job_deleted' });
  assert.deepEqual(service.getWritebackSource(preview.id).rawRows, rawRows);
});

test('terminal task cannot be deleted until afterJob finishes', async t => {
  const gate = barrier(); const { db, runner } = setup(t);
  runner.bitableSync = { async afterJob() { gate.enter(); await gate.waiting; } };
  const { jobId } = runner.startLinkImport([ID]); await gate.entered;
  try {
    assert.equal(db.getJob(jobId).status, 'success');
    assert.throws(() => runner.deleteJob(jobId), { code: 'job_busy' });
    gate.release(); await runner.idle();
    assert.equal(runner.deleteJob(jobId).deleted, true);
    assert.equal(db.getWork(ID).aweme_id, ID); assert.equal(db.listComments(ID).length, 1);
    assert.equal(db.getWork(ID).collection_job_id, null);
  } finally { gate.release(); }
});

test('immediate termination records its completion time instead of looking indefinitely unfinished', async t => {
  const { runner, db, calls } = setup(t);
  const { jobId } = runner.startLinkImport([ID]);
  const job = runner.control(jobId, 'terminate');
  assert.equal(job.status, 'terminated');
  assert.ok(Number.isFinite(Date.parse(job.finished_at)), 'terminal job requires a recorded finish time');
  await runner.idle();
  assert.equal(db.getJob(jobId).finished_at, job.finished_at);
  assert.equal(calls.length, 0);
});

test('restart completes a pending termination across paused work projections without changing successful items', t => {
  const { db } = setup(t);
  const jobId = db.insertJob('refresh', 'fixture', 'terminating', { scope: 'all', ids: [ID] });
  db.upsertWork(video(ID), { source: 'internal' });
  db.setWorkCollection(ID, { status: 'paused', flags: ['collection_in_progress'], jobId });
  for (const status of ['paused', 'blocked', 'interrupted', 'success']) db.recordJobItem(jobId, status, { status, workId: ID });
  assert.equal(db.recoverInterruptedJobs(), 1);
  const job = db.getJob(jobId);
  assert.equal(job.status, 'terminated'); assert.ok(Number.isFinite(Date.parse(job.finished_at)));
  assert.equal(db.getWork(ID).collection_status, 'terminated');
  for (const item of job.items) assert.equal(item.status, item.item_key === 'success' ? 'success' : 'terminated');
  assert.equal(db.recoverInterruptedJobs(), 0);
});

test('termination during paused final log closes immediately rather than remaining terminating', async t => {
  const gate = barrier();
  const fixture = setup(t, { async collectComments() { gate.enter(); await gate.waiting; return { comments: [], flags: [] }; } });
  const { db, runner } = fixture;
  const finish = db.finishJob; let action;
  db.finishJob = (id, patch) => {
    const result = finish(id, patch);
    if (patch.status === 'paused') queueMicrotask(() => { action = runner.control(id, 'terminate'); });
    return result;
  };
  const { jobId } = runner.startLinkImport([ID]); await gate.entered;
  try {
    runner.control(jobId, 'pause'); gate.release(); await runner.idle();
    assert.ok(action, 'terminate ran after paused state was durable, during asynchronous log completion');
    assert.equal(db.getJob(jobId).status, 'terminated');
    assert.throws(() => runner.control(jobId, 'resume'), { code: 'invalid_job_state' });
  } finally { gate.release(); }
});

test('pause before throttled first search request does not freeze an empty target set', async t => {
  const client = new CollectorClient({ baseUrl: 'http://127.0.0.1:1', requestDelayMs: 60, searchMaxPages: 2 });
  client.pairToken = 'synthetic'; client.lastCallAt = Date.now();
  const { runner, db } = setup(t, { setReadGuard: guard => client.setReadGuard(guard), searchVideos: (...args) => client.searchVideos(...args) });
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(String(url), /\/v1\/explore\/read$/);
    reads++; return new Response(JSON.stringify({ items: [], hasMore: false }));
  });
  const { jobId } = runner.startKeywordSearch('隔离关键词').jobs[0];
  await new Promise(resolve => setImmediate(resolve));
  runner.control(jobId, 'pause'); await runner.idle();
  assert.equal(reads, 0); assert.equal(db.getJob(jobId).status, 'paused');
  assert.equal(db.getJob(jobId).checkpoint.targets, null);
  runner.control(jobId, 'resume'); await runner.idle();
  assert.equal(reads, 1); assert.equal(db.getJob(jobId).status, 'success');
});
