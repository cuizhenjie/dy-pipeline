import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { createReport, getReport } from '../src/reports.mjs';
import { queryFilters, startServer, toCsv } from '../src/server.mjs';

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'douyin-test-'));
  const db = openDb(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}
const video = (id = '12345678', overrides = {}) => ({
  id: `explore:${id}`, videoId: id, url: `https://www.douyin.com/video/${id}`, title: '测试文案',
  authorProfile: { id: 'sec-one', handle: 'douyin_one', name: '测试作者' },
  publishedAt: '2026-11-17T04:00:00.000Z', stats: { diggCount: 50, commentCount: 3 }, ...overrides,
});
const comment = { id: 'c1', text: '什么时候更新？', publishedAt: '2026-11-18T01:00:00.000Z', likes: 1 };

test('one work preserves two sources and all keyword provenance', t => {
  const db = setup(t);
  db.upsertWork(video(), { source: 'external', keyword: '面提' });
  db.upsertWork(video(), { source: 'external', keyword: '面部提升' });
  db.upsertWork(video(), { source: 'internal' });
  assert.equal(db.countWorks(), 1);
  assert.equal(db.countWorks({ source: 'internal' }), 1);
  assert.equal(db.countWorks({ source: 'external' }), 1);
  assert.deepEqual(db.getWork('12345678').sources, ['external', 'internal']);
  assert.equal(db.listWorks({ keyword: '面提' }).length, 1);
  assert.equal(db.listWorks({ keyword: '面部提升' }).length, 1);
});

test('comment replay updates fields without increasing inserted count; reply relations preserved', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  assert.equal(db.insertComment(comment, '12345678'), true);
  assert.equal(db.insertComment({ ...comment, likes: 10 }, '12345678'), false);
  assert.equal(db.insertComment({ ...comment, id: 'c2', parentId: 'c1' }, '12345678'), true);
  const rows = db.listComments('12345678');
  assert.equal(rows.length, 2); assert.equal(rows[0].likes, 10);
  assert.equal(rows[1].root_comment_id, 'c1'); assert.equal(rows[1].reply_to_comment_id, null);
});

test('missing platform id gets an explicitly local, stable id', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  const missing = { ...comment, id: null };
  assert.equal(db.insertComment(missing, '12345678'), true);
  assert.equal(db.insertComment(missing, '12345678'), false);
  assert.match(db.listComments('12345678')[0].cid, /^local:/);
  assert.equal(db.listComments('12345678')[0].platform_cid, null);
});

test('later observations fill missing comment timestamp and author without counting a new comment', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  db.insertComment({ id: 'c1', text: '原始评论' }, '12345678');
  assert.equal(db.insertComment({ ...comment, author: { id: 'author-1', name: '作者', handle: 'handle-1' } }, '12345678'), false);
  const row = db.listComments('12345678')[0];
  assert.equal(row.published_at, comment.publishedAt);
  assert.equal(row.author_sec_uid, 'author-1'); assert.equal(row.author_douyin_id, 'handle-1');
});

test('sparse comment refresh does not erase known text or thread relationships', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  db.insertComment({ ...comment, parentId: 'root', replyToName: '对方', replyToCommentId: 'target' }, '12345678');
  db.insertComment({ id: comment.id, likes: 7 }, '12345678');
  const row = db.listComments('12345678')[0];
  assert.equal(row.content, comment.text); assert.equal(row.parent_cid, 'root');
  assert.equal(row.reply_to_comment_id, 'target'); assert.equal(row.reply_to_name, '对方'); assert.equal(row.likes, 7);
});

test('comment IDs cannot silently move to a different work', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' }); db.upsertWork(video('22345678'), { source: 'internal' });
  db.insertComment(comment, '12345678');
  assert.throws(() => db.insertComment(comment, '22345678'), /comment_work_conflict/);
});

test('interrupted jobs preserve parameters and already collected rows', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  const id = db.insertJob('link_import', '1 link', 'queued', { links: [video().url] });
  db.recordJobItem(id, 'input-0', { workId: '12345678', status: 'pending' });
  db.setWorkCollection('12345678', { status: 'running', flags: ['collection_in_progress'], jobId: id });
  assert.equal(db.recoverInterruptedJobs(), 1);
  const job = db.getJob(id);
  assert.equal(job.status, 'interrupted'); assert.equal(job.items[0].status, 'interrupted');
  assert.deepEqual(job.params.links, [video().url]); assert.equal(db.countWorks(), 1);
  const snapshot = createReport(db);
  assert.equal(snapshot.quality.statuses.success, 0);
  assert.ok(snapshot.quality.flags.some(flag => flag.code === 'process_interrupted'));
  assert.equal(db.recoverInterruptedJobs(), 0);
});

test('keywords can change or archive without deleting observed historical matches', t => {
  const db = setup(t); db.insertKeyword('面提'); const id = db.listKeywords()[0].id;
  db.upsertWork(video(), { source: 'external', keyword: '面提' });
  db.updateKeyword(id, { word: '面部提升', enabled: false });
  assert.equal(db.listEnabledKeywords().length, 0);
  assert.equal(db.listWorks({ keyword: '面提' }).length, 1);
  assert.equal(db.archiveKeyword(id), true); assert.equal(db.listKeywords().length, 0);
  assert.equal(db.countWorks(), 1);
});

test('keyword API serializes enabled as boolean in list responses', async t => {
  const db = setup(t); db.insertKeyword('面提'); const base = await serve(t, db);
  const list = await (await fetch(base + '/keywords')).json();
  assert.equal(typeof list.keywords[0].enabled, 'boolean');
  assert.equal(list.keywords[0].enabled, true);
  db.updateKeyword(db.listKeywords()[0].id, { enabled: false });
  const toggled = await (await fetch(base + '/keywords')).json();
  assert.equal(typeof toggled.keywords[0].enabled, 'boolean');
  assert.equal(toggled.keywords[0].enabled, false);
});

test('report is a frozen DB snapshot, with overlap, missing values and quality explicitly retained', t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' }); db.upsertWork(video(), { source: 'external', keyword: '面提' });
  db.insertComment(comment, '12345678'); db.insertComment({ ...comment, id: 'c2', parentId: 'c1' }, '12345678');
  db.setWorkCollection('12345678', { status: 'partial', flags: ['reply_page_limit'] });
  const report = createReport(db, { source: 'all' }, '周期复盘');
  assert.equal(report.metrics.works, 1); assert.equal(report.metrics.internalWorks, 1); assert.equal(report.metrics.externalWorks, 1);
  assert.equal(report.metrics.primaryComments, 1); assert.equal(report.metrics.replies, 1);
  assert.deepEqual(report.metrics.collections, { value: null, knownWorks: 0, totalWorks: 1 });
  assert.equal(report.quality.statuses.partial, 1); assert.equal(report.keywords[0].works, 1);
  db.upsertWork(video('12345678', { stats: { diggCount: 99 } }), { source: 'internal' });
  assert.equal(getReport(db, report.id).metrics.likes.value, 50);
  assert.equal(createReport(db).metrics.likes.value, 99);
});

test('date filter uses Shanghai calendar boundaries and rejects invalid dates', () => {
  assert.deepEqual(queryFilters({ since: '2026-11-18', until: '2026-11-18' }), {
    source: 'all', since: '2026-11-17T16:00:00.000Z', until: '2026-11-18T15:59:59.999Z',
  });
  assert.throws(() => queryFilters({ since: '2026-02-30' }), /日期无效/);
  assert.throws(() => queryFilters({ since: '2026-13-01' }), /日期无效/);
  assert.throws(() => queryFilters({ since: '2026-02-30T00:00:00Z' }), /日期无效/);
  assert.throws(() => queryFilters({ since: '2026-11-19', until: '2026-11-18' }), /开始时间/);
});

test('CSV is formula-safe and escapes multiline quoted public content', () => {
  const csv = toCsv([{ text: '=HYPERLINK("x")\nnext' }], [{ key: 'text', label: '内容' }]);
  assert.ok(csv.startsWith('\ufeff内容\r\n'));
  assert.ok(csv.includes('"\'=HYPERLINK(""x"")\nnext"'));
});

async function serve(t, db, options = {}) {
  const runner = { collector: { health: async () => ({}) }, status: () => ({ paused: false }), resume: () => ({ paused: false }),
    startKeywordSearch: keyword => ({ jobs: [{ jobId: db.insertJob('keyword_search', keyword, 'queued') }] }),
    startLinkImport: links => ({ jobId: db.insertJob('link_import', links.join(','), 'queued') }),
    startRefresh: () => ({ jobId: db.insertJob('refresh', 'all', 'queued') }),
  };
  const server = startServer({ db, runner, config: { server: { port: 0, ...options } }, bitableSync: { enabled: () => false }, log: { log() {} } });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}
const post = (body = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('API supports account, link and bounded pagination, CSV exports every matching row', async t => {
  const db = setup(t);
  for (let i = 0; i < 503; i++) db.upsertWork(video(String(12345000 + i)), { source: 'internal' });
  const base = await serve(t, db);
  const result = await (await fetch(base + '/works?account=douyin_one&limit=2&offset=500')).json();
  assert.equal(result.total, 503); assert.equal(result.works.length, 2);
  const one = await (await fetch(base + '/works?url=' + encodeURIComponent(video('12345001').url))).json();
  assert.equal(one.total, 1);
  const csv = await (await fetch(base + '/works?format=csv&limit=2')).text();
  assert.equal(csv.split('\r\n').length, 504);
  assert.equal((await fetch(base + '/works?limit=-1')).status, 400);
});

test('API creates immutable reports and rejects malformed or cross-origin writes', async t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' }); const base = await serve(t, db);
  const result = await fetch(base + '/reports', post({ title: '真实快照' }));
  assert.equal(result.status, 201); const report = await result.json();
  assert.equal((await (await fetch(base + '/reports/' + report.id)).json()).title, '真实快照');
  assert.equal((await (await fetch(base + '/reports')).json()).reports.length, 1);
  assert.equal((await fetch(base + '/keywords', { ...post({ word: '面提' }), headers: { 'Content-Type': 'application/json', Origin: 'https://invalid.example' } })).status, 403);
  assert.equal((await fetch(base + '/keywords', { ...post({}), body: '[' })).status, 400);
  assert.equal((await fetch(base + '/jobs/link-import', post({ links: ['x', 4] }))).status, 400);
  assert.equal((await fetch(base + '/reports', post({ since: '2026-99-99' }))).status, 400);
});

test('deleting a report removes only that snapshot and 404s on unknown ids', async t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' }); const base = await serve(t, db);
  const first = await (await fetch(base + '/reports', post({ title: '第一份' }))).json();
  const second = await (await fetch(base + '/reports', post({ title: '第二份' }))).json();
  const deleted = await fetch(base + '/reports/' + first.id, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, deleted: first.id });
  assert.equal((await fetch(base + '/reports/' + first.id)).status, 404);
  assert.equal((await (await fetch(base + '/reports/' + second.id)).json()).title, '第二份');
  assert.equal((await (await fetch(base + '/reports')).json()).reports.length, 1);
  assert.equal((await fetch(base + '/reports/' + first.id, { method: 'DELETE' })).status, 404);
  assert.equal((await fetch(base + '/reports/not-a-uuid', { method: 'DELETE' })).status, 404);
});

test('optional API token applies to read and write endpoints', async t => {
  const db = setup(t); const base = await serve(t, db, { apiToken: 'fixture-token' });
  assert.equal((await fetch(base + '/keywords')).status, 401);
  assert.equal((await fetch(base + '/keywords', { headers: { Authorization: 'Bearer fixture-token' } })).status, 200);
});

test('supervised pipelines reject requests without a token unless explicitly opted out', async t => {
  const prior = [process.env.PIPELINE_SUPERVISED, process.env.PIPELINE_ALLOW_UNAUTHENTICATED];
  t.after(() => {
    for (const [key, value] of [['PIPELINE_SUPERVISED', prior[0]], ['PIPELINE_ALLOW_UNAUTHENTICATED', prior[1]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const db = setup(t);
  process.env.PIPELINE_SUPERVISED = '1';
  delete process.env.PIPELINE_ALLOW_UNAUTHENTICATED;
  const guarded = await serve(t, db);
  // 健康探针保持可达，避免宿主把管道误判为不健康；其余接口默认 401。
  assert.equal((await fetch(guarded + '/health')).status, 200);
  assert.equal((await fetch(guarded + '/keywords')).status, 401);
  assert.equal((await fetch(guarded + '/studio/credentials')).status, 401);

  process.env.PIPELINE_ALLOW_UNAUTHENTICATED = '1';
  const open = await serve(t, db);
  assert.equal((await fetch(open + '/keywords')).status, 200);
});

test('comment CSV retains author, engagement, relations and quality present in JSON', async t => {
  const db = setup(t); db.upsertWork(video(), { source: 'internal' });
  db.insertComment({ ...comment, name: '评论样本', author: { handle: 'comment_handle' }, likes: 23 }, '12345678');
  db.setWorkCollection('12345678', { status: 'partial', flags: ['reply_limit'] });
  const base = await serve(t, db);
  const payload = await (await fetch(base + '/works/12345678/comments')).json();
  const csv = await (await fetch(base + '/works/12345678/comments.csv')).text();
  assert.equal(payload.comments[0].author_nickname, '评论样本');
  for (const field of ['评论者昵称', '评论者抖音号', '评论点赞量', '评论样本', 'comment_handle', '23', 'partial', 'reply_limit']) assert.ok(csv.includes(field));
});
