import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BreakdownJobs } from '../src/breakdownJobs.mjs';
import { openDb } from '../src/db.mjs';
import { parseWorkLinks } from '../src/linkParser.mjs';

const work = '7000000001234567890';
const canonical = 'https://www.douyin.com/video/' + work;
const short = 'https://v.douyin.com/shareAb1/';

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'breakdown-submit-'));
  const db = openDb(dir);
  const jobs = new BreakdownJobs({
    db, config: { dataDir: dir, llm: { enabled: true } },
    downloads: { get: id => db.getDownload(id), enqueue: () => assert.fail('unexpected download') },
    readSession: async () => ({ state: 'connected' }),
    analyze: async ({ title, sourceUrl }) => ({ title, sourceUrl, shots: [] }),
    ...overrides,
  });
  // Keep the worker busy until all concurrent submissions have been observed.
  const gate = Promise.withResolvers();
  jobs.queue = gate.promise;
  t.after(async () => { gate.resolve(); await jobs.stop(); db.close(); await rm(dir, { recursive: true, force: true }); });
  async function video(filename = '本地视频.mp4') {
    const file = path.join(dir, filename);
    await writeFile(file, 'local video');
    return db.insertDownload({ work_id: work, source_url: canonical, status: 'completed', channel: 'ddr',
      file_name: path.basename(file), file_path: file, mime_type: ' VIDEO/MP4; codecs=avc1' });
  }
  return { jobs, db, video, start: gate.resolve };
}

test('link validation is local and an upstream short-link failure remains in job history', async t => {
  let calls = 0;
  const { jobs, start } = await fixture(t, { parseWorkLinks: (inputs, options) => parseWorkLinks(inputs, {
    ...options, fetchImpl: async () => { calls++; return new Response(null, { status: 503 }); },
  }) });
  await assert.rejects(jobs.submit({ url: 'https://v.douyin.com.example.org/share' }), { code: 'invalid_url' });
  assert.equal(jobs.list(10, 0).total, 0);
  const job = await jobs.submit({ url: '复制，打开抖音 ' + short });
  assert.equal(job.status, 'queued');
  assert.equal(job.sourceUrl, short);
  assert.equal((await jobs.submit({ url: short })).id, job.id);
  assert.equal(calls, 0);
  start(); await jobs.queue;
  assert.equal(calls, 1);
  assert.equal(jobs.get(job.id).status, 'failed');
  assert.match(jobs.get(job.id).error, /HTTP 503/);
});

test('disconnected or explicitly signed-out accounts fail in history before external resolution', async t => {
  let sessions = 0, resolutions = 0, downloads = 0;
  const { jobs, start, db } = await fixture(t, {
    readSession: async () => { sessions++; return { state: 'disconnected', message: '请先登录抖音' }; },
    parseWorkLinks: () => { resolutions++; throw new Error('unexpected network'); },
    downloads: { enqueue: () => { downloads++; throw new Error('unexpected download'); } },
  });
  const first = await jobs.submit({ url: short });
  start(); await jobs.queue;
  assert.match(jobs.get(first.id).error, /登录/);
  db.setDouyinSignedOut(true);
  const next = await jobs.submit({ url: short });
  const direct = await jobs.submit({ url: canonical });
  await jobs.queue;
  assert.match(jobs.get(next.id).error, /已退出/);
  assert.match(jobs.get(direct.id).error, /已退出/);
  assert.deepEqual({ sessions, resolutions, downloads }, { sessions: 1, resolutions: 0, downloads: 0 });
});

test('a sign-out between redirects prevents the next external fetch', async t => {
  let requests = 0;
  const { jobs, db, start } = await fixture(t, { parseWorkLinks: (inputs, options) => parseWorkLinks(inputs, {
    ...options, fetchImpl: async () => {
      requests++; db.setDouyinSignedOut(true);
      return new Response(null, { status: 302, headers: { Location: 'https://v.douyin.com/next/' } });
    },
  }) });
  const job = await jobs.submit({ url: short });
  start(); await jobs.queue;
  assert.equal(requests, 1);
  assert.match(jobs.get(job.id).error, /已退出/);
});

test('a resolved short link keeps its submitted source and the actual work title', async t => {
  const { jobs, db, start, video } = await fixture(t, {
    parseWorkLinks: async () => ({ entries: [{ id: work }] }),
  });
  await video();
  db.upsertWork({ id: work, title: '已采集作品的标题' }, { source: 'internal' });
  const job = await jobs.submit({ url: short });
  assert.equal(job.workId, null);
  start(); await jobs.queue;
  const done = jobs.get(job.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.workId, work);
  assert.equal(done.title, '已采集作品的标题');
  assert.equal(done.report.title, done.title);
  assert.equal(done.report.sourceUrl, short);
});

test('the link and library entry points share an active job in either order while offline', async t => {
  let sessions = 0;
  const { jobs, db, video, start } = await fixture(t, { readSession: () => { sessions++; return { state: 'disconnected' }; } });
  db.setDouyinSignedOut(true);
  const row = await video();
  const byId = { downloadId: row.download_id }, byLink = { url: canonical };
  const first = await jobs.submit(byLink);
  assert.equal(first.downloadId, row.download_id);
  assert.equal((await jobs.submit(byId)).id, first.id);
  const second = await jobs.submit({ ...byId, useVision: true });
  assert.equal((await jobs.submit({ ...byLink, useVision: true })).id, second.id);
  assert.notEqual(first.id, second.id);
  start(); await jobs.queue;
  for (const job of [first, second]) {
    assert.equal(jobs.get(job.id).status, 'completed', jobs.get(job.id).error);
    assert.equal(jobs.get(job.id).title, row.file_name);
  }
  assert.equal(sessions, 0);
  assert.equal(jobs.list(10, 0).total, 2);
});

test('shutdown seals submissions before the existing queue drains', async t => {
  const { jobs, start } = await fixture(t);
  const stopped = jobs.stop();
  await assert.rejects(jobs.submit({ url: short }), { status: 503, code: 'service_stopping' });
  start(); await stopped;
  await assert.rejects(jobs.submit({ url: canonical }), { status: 503 });
  assert.equal(jobs.list(10, 0).total, 0);
});

test('an explicit file never joins an unbound link job which could choose another same-work download', async t => {
  const used = [];
  const { jobs, db, video, start } = await fixture(t, {
    analyze: async ({ filePath }) => { used.push(path.basename(filePath)); return { shots: [] }; },
  });
  const unbound = await jobs.submit({ url: canonical });
  assert.equal(unbound.downloadId, null);
  const chosen = await video('A.mp4');
  const latest = await video('B.mp4');
  db.db.prepare('UPDATE media_downloads SET created_at=? WHERE download_id=?').run('2099-01-01', latest.download_id);
  const explicit = await jobs.submit({ downloadId: chosen.download_id });
  assert.notEqual(explicit.id, unbound.id);
  start(); await jobs.queue;
  assert.deepEqual(used, ['B.mp4', 'A.mp4']);
  assert.equal(jobs.get(explicit.id).downloadId, chosen.download_id);
});
