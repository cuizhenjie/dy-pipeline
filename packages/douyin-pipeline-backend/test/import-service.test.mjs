import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import ExcelJS from 'exceljs';
import { openDb } from '../src/db.mjs';
import { EXCEL_BYTES, parseExcelUpload, selectExcelSheet } from '../src/excelImport.mjs';
import { ImportService, normalizeImportRows } from '../src/importService.mjs';
import { Runner } from '../src/runner.mjs';
import { startServer } from '../src/server.mjs';

const ID = '7312345678901234567';
const SECOND = '7312345678901234568';
const THIRD = '7312345678901234569';
const NOW = Date.parse('2026-11-18T04:00:00Z');
const workUrl = id => `https://www.douyin.com/video/${id}`;
const noNetwork = async () => { throw new Error('Unexpected external network request'); };
const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-import-test' }, body: JSON.stringify(body) });
const headers = { Authorization: 'Bearer isolated-import-test' };
const video = (id, stats = {}, author = 'author-a') => ({ videoId: id, url: workUrl(id), title: '作品样本',
  authorProfile: { id: author, handle: `handle-${author}`, name: `昵称-${author}` }, stats,
  publishedAt: '2026-11-17T04:00:00Z' });

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-import-test-'));
  const db = openDb(dir);
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
  const calls = [];
  const runner = { startLinkImport(ids) {
    calls.push([...ids]);
    return { jobId: db.insertJob('link_import', `${ids.length} works`, 'queued', { links: ids }) };
  } };
  const service = new ImportService({ db, runner, fetchImpl: noNetwork, now: () => NOW });
  return { db, dir, runner, service, calls };
}

let workbookFixture;
async function upload() {
  workbookFixture ??= (async () => {
    const book = new ExcelJS.Workbook();
    const one = book.addWorksheet('作品');
    one.addRow(['作品ID', '分享链接', '备注']);
    one.addRow([ID, { text: '查看作品', hyperlink: workUrl(ID) }, { richText: [{ text: '运营' }, { text: '备注' }] }]);
    one.addRow([null, `6.66 打开抖音 ${workUrl(ID)} 复制查看`]);
    one.addRow([Number(ID), null]);
    one.addRow([{ formula: '"' + SECOND + '"', result: SECOND }, null]);
    one.addRow([ID, workUrl(SECOND)]);
    one.addRow([null, { text: '另一个作品', hyperlink: workUrl(SECOND) }]);
    const two = book.addWorksheet('第二张');
    two.addRow(['说明：实际表头在第二行']);
    two.addRow(['视频id', '作品链接']);
    two.addRow([THIRD, workUrl(THIRD)]);
    return { filename: '导入样本.xlsx', contentBase64: Buffer.from(await book.xlsx.writeBuffer()).toString('base64') };
  })();
  return workbookFixture;
}

test('XLSX worker preserves sheets, exact text IDs, hyperlinks and rich text without formula evaluation', async () => {
  const document = await parseExcelUpload(await upload());
  assert.deepEqual(document.sheets.map(s => s.name), ['作品', '第二张']);
  assert.match(document.source.sha256, /^[a-f0-9]{64}$/);
  const selected = selectExcelSheet(document);
  assert.equal(selected.rawRows[0].cells.c1.value, ID);
  assert.equal(selected.rawRows[0].cells.c2.hyperlink, workUrl(ID));
  assert.equal(selected.rawRows[0].cells.c3.value, '运营备注');
  assert.equal(selected.rawRows[2].cells.c1.kind, 'number');
  assert.equal(selected.rawRows[3].cells.c1.kind, 'formula');
  assert.equal(selectExcelSheet(document, { sheet: '第二张', headerRow: 2 }).rawRows[0].cells.c1.value, THIRD);
  for (const options of [{ sheet: '不存在' }, { headerRow: 0 }, { headerRow: 51 }, { headerRow: 1.5 }]) {
    assert.throws(() => selectExcelSheet(document, options), { code: 'invalid_excel' });
  }
});

test('preview distinguishes duplicate rows, numeric precision loss, formulas and ID/link disagreement', async t => {
  const { service, db, calls } = setup(t);
  const preview = await service.excel(await upload());
  assert.deepEqual(preview.mapping, { workId: 'c1', workUrl: 'c2' });
  assert.deepEqual(preview.counts, { total: 6, valid: 2, invalid: 3, duplicates: 1, uniqueWorks: 2 });
  assert.deepEqual(preview.rows.map(r => r.status), ['valid', 'duplicate', 'invalid', 'invalid', 'invalid', 'valid']);
  assert.equal(preview.rows[1].duplicateOf, 2);
  assert.match(preview.rows[2].reason, /精度|文本/);
  assert.match(preview.rows[3].reason, /公式/);
  assert.match(preview.rows[4].reason, /不同作品/);
  assert.equal(preview.rows[5].workId, SECOND);
  assert.equal(db.countWorks(), 0); assert.equal(db.listJobs().length, 0); assert.equal(calls.length, 0);
});

test('sheet/header remap creates an independent preview and preserves the original', async t => {
  const { service } = setup(t);
  const first = await service.excel(await upload());
  const second = await service.remap(first.id, { sheet: '第二张', headerRow: 2, mapping: { workId: 'c1', workUrl: 'c2' } });
  assert.notEqual(first.id, second.id);
  assert.equal(second.sheet, '第二张'); assert.equal(second.headerRow, 2);
  assert.equal(second.rows[0].workId, THIRD); assert.equal(second.counts.uniqueWorks, 1);
  assert.deepEqual(service.get(first.id), first);
  assert.equal(service.list().length, 2);
  assert.equal('rows' in service.list()[0], false);
  await assert.rejects(service.remap(first.id, { mapping: { workId: 'missing' } }), /映射列不存在/);
  await assert.rejects(service.remap(first.id, { mapping: { workId: 'c1', workUrl: 'c1' } }), /同一列/);
});

test('XLSX upload rejects legacy formats, noncanonical base64, oversized content and damaged ZIP', async () => {
  const good = await upload();
  for (const filename of ['old.xls', '../file.xlsx', 'folder/file.xlsx', 'folder\\file.xlsx']) {
    await assert.rejects(parseExcelUpload({ ...good, filename }), { code: 'invalid_excel' });
  }
  for (const contentBase64 of ['', '!!!!', 'Zg=', good.contentBase64 + '\n', Buffer.alloc(EXCEL_BYTES + 1).toString('base64')]) {
    await assert.rejects(parseExcelUpload({ filename: 'test.xlsx', contentBase64 }), { code: 'invalid_excel' });
  }
  await assert.rejects(parseExcelUpload({ filename: 'broken.xlsx', contentBase64: Buffer.from('not a zip').toString('base64') }), /ZIP/);
  const truncated = Buffer.from(good.contentBase64, 'base64').subarray(0, -12);
  await assert.rejects(parseExcelUpload({ filename: 'truncated.xlsx', contentBase64: truncated.toString('base64') }), /ZIP/);
  const expanded = Buffer.from(good.contentBase64, 'base64');
  const end = expanded.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expanded.writeUInt32LE(21 * 1024 * 1024, expanded.readUInt32LE(end + 16) + 24);
  await assert.rejects(parseExcelUpload({ filename: 'oversized-entry.xlsx', contentBase64: expanded.toString('base64') }), /ZIP/);
});

test('short-link resolution is cached, bounded by allowed hosts and keeps per-row errors', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url); assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: url.endsWith('/safe/') ? workUrl(ID) : 'http://127.0.0.1/private' } });
  };
  const rawRows = ['https://v.douyin.com/safe/', 'https://v.douyin.com/safe/', 'https://v.douyin.com/unsafe/'].map((value, i) => ({ rowNumber: i + 2, cells: { url: { kind: 'text', value } } }));
  const result = await normalizeImportRows(rawRows, [{ key: 'url', label: '分享链接' }], { workUrl: 'url' }, { fetchImpl });
  assert.deepEqual(result.rows.map(r => r.status), ['valid', 'duplicate', 'invalid']);
  assert.match(result.rows[2].reason, /允许范围/);
  assert.equal(calls.length, 2); assert.ok(calls.every(url => url.startsWith('https://v.douyin.com/')));
});

test('commit queues each unique ID exactly once and survives service reconstruction', async t => {
  const { service, db, runner, calls } = setup(t);
  const preview = await service.excel(await upload());
  const first = service.commit(preview.id);
  const second = service.commit(preview.id);
  assert.equal(first.jobId, second.jobId); assert.equal(second.reused, true);
  assert.deepEqual(calls, [[ID, SECOND]]);
  assert.equal(db.listJobs().length, 1); assert.equal(db.countWorks(), 0);
  const restored = new ImportService({ db, runner, fetchImpl: noNetwork, now: () => NOW });
  assert.equal(restored.commit(preview.id).jobId, first.jobId);
  assert.equal(restored.get(preview.id).status, 'committed');
  assert.equal(restored.get(preview.id).jobStatus, 'queued');
  assert.equal(calls.length, 1);
});

test('failed enqueue rolls back the queued job, manual sync exclusion and commit marker together', async t => {
  const { db, service } = setup(t);
  const preview = await service.excel(await upload());
  service.runner = { startLinkImport() { db.insertJob('link_import', 'rollback', 'queued'); throw new Error('injected enqueue failure'); } };
  assert.throws(() => service.commit(preview.id), /injected enqueue failure/);
  assert.equal(db.listJobs().length, 0);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM manual_work_sync').get().n, 0);
  assert.equal(service.get(preview.id).status, 'preview');
  service.runner = { startLinkImport(ids) { return { jobId: db.insertJob('link_import', 'retry', 'queued', { links: ids }) }; } };
  assert.ok(service.commit(preview.id).jobId); assert.equal(db.listJobs().length, 1);
});

test('real Runner with a fake collector keeps newly imported works out of automatic dirtyWorks', async t => {
  const { db, dir, service } = setup(t);
  const details = [];
  const collector = {
    async getDetail(id) { details.push(id); return video(id, { diggCount: 12, commentCount: 0, shareCount: 4 }); },
    async collectComments() { return { comments: [], flags: [] }; },
    async closeSession() {},
  };
  const runner = new Runner({ db, collector, config: { dataDir: dir, collector: { maxCommentsWithReplies: 10 }, filters: {} }, now: () => NOW, log: { warn() {} } });
  service.runner = runner;
  const p = await service.excel(await upload());
  const result = service.commit(p.id); await runner.idle();
  assert.deepEqual(details, [ID, SECOND]);
  assert.equal(db.getJob(result.jobId).status, 'success'); assert.equal(db.countWorks(), 2);
  assert.deepEqual(db.dirtyWorks(100), []);
  db.upsertWork(video(THIRD, { diggCount: 3 }), { source: 'external', keyword: '测试' });
  assert.deepEqual(db.dirtyWorks(100).map(w => w.aweme_id), [THIRD]);
  db.upsertWork(video(ID, { diggCount: 18 }), { source: 'internal' });
  assert.deepEqual(db.dirtyWorks(100).map(w => w.aweme_id), [THIRD]);
});

test('expired previews cannot remap/commit; invalid-only previews never create jobs', async t => {
  const { service, db } = setup(t);
  const p = await service.excel(await upload());
  service.now = () => NOW + 31 * 60_000;
  assert.throws(() => service.commit(p.id), { code: 'preview_expired', status: 410 });
  await assert.rejects(service.remap(p.id, {}), { code: 'preview_expired' });
  service.now = () => NOW;
  const invalid = await service.remap(p.id, { mapping: { workId: 'c3' } });
  assert.equal(invalid.counts.valid, 0);
  assert.throws(() => service.commit(invalid.id), /没有有效作品/);
  assert.equal(db.listJobs().length, 0);
});

test('Bitable source imports preserve original raw rows and record identities for later writeback', async t => {
  const { service, db, runner } = setup(t);
  const artifact = { kind: 'bitable', source: { appToken: 'appFixture', tableId: 'tblFixture', viewId: 'vewFixture' },
    columns: [{ key: 'fldLink', label: '分享链接' }, { key: 'fldNote', label: '备注' }],
    rawRows: ['recOne', 'recTwo'].map((recordId, index) => ({ rowNumber: index + 1, recordId,
      cells: { fldLink: { kind: 'link', value: '原始分享文字', hyperlink: workUrl(ID) }, fldNote: { kind: 'text', value: '不能丢失的运营备注' } } })) };
  service.bitable = { async readSource() { return structuredClone(artifact); } };
  const p = await service.bitablePreview({ url: 'https://fixture.feishu.cn/base/appFixture?table=tblFixture' });
  assert.deepEqual(p.rows.map(r => r.recordId), ['recOne', 'recTwo']);
  assert.deepEqual(p.rows.map(r => r.status), ['valid', 'duplicate']);
  const restored = new ImportService({ db, runner, fetchImpl: noNetwork, now: () => NOW });
  assert.deepEqual(restored.getWritebackSource(p.id).rawRows, artifact.rawRows);
  const mapped = await restored.remap(p.id, { mapping: { workUrl: 'fldLink' } });
  assert.notEqual(mapped.id, p.id);
  assert.deepEqual(restored.getWritebackSource(mapped.id).rawRows, artifact.rawRows);
  const xlsx = await service.excel(await upload());
  assert.throws(() => service.getWritebackSource(xlsx.id), /Excel没有原表记录/);
});

test('accounts aggregate distinct works across sources while retaining unknown metrics as null', t => {
  const { db } = setup(t);
  db.upsertWork(video(ID, { diggCount: 10, commentCount: 2, shareCount: 4 }), { source: 'internal' });
  db.upsertWork(video(ID, { diggCount: 10, commentCount: 2, shareCount: 4 }), { source: 'external', keyword: '甲' });
  db.upsertWork(video(ID, { diggCount: 10, commentCount: 2, shareCount: 4 }), { source: 'external', keyword: '乙' });
  db.upsertWork(video(SECOND, { diggCount: 0, shareCount: null }), { source: 'external' });
  db.upsertWork(video(THIRD, {}, 'author-b'), { source: 'internal' });
  const accounts = db.listAccounts({ source: 'all' });
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].works_count, 2); assert.equal(accounts[0].digg_count, 10);
  assert.equal(accounts[0].known_digg_count, 2); assert.equal(accounts[0].known_share_count, 1);
  assert.equal(accounts[0].share_count, 4); assert.equal(accounts[0].comment_count, 2);
  assert.equal(accounts[1].digg_count, null); assert.equal(accounts[1].share_count, null);
  assert.equal(accounts[1].known_digg_count, 0);
  assert.equal(db.listAccounts({ source: 'internal' })[0].works_count, 1);
  assert.equal(db.countAccounts({ source: 'external' }), 1);
  assert.equal(db.countAccounts({ q: 'handle-author-a' }), 1);
  assert.equal(db.listAccounts({ limit: 1, offset: 1 })[0].sec_uid, 'author-b');
});

function seedComments(db) {
  db.upsertWork(video(ID, { shareCount: 0 }), { source: 'internal' });
  db.upsertWork(video(SECOND, { shareCount: 7 }), { source: 'external' });
  db.insertComment({ id: 'root', text: '咨询问题', author: { id: 'commenter', handle: 'reader', name: '读者' }, likes: 3 }, ID);
  db.insertComment({ id: 'reply', parentId: 'root', replyToCommentId: 'root', replyToName: '读者', text: '=回复问题', author: { id: 'replier', handle: 'reply-reader', name: '回复者' }, likes: 0 }, ID);
  db.insertComment({ id: 'elsewhere', text: '另一作品', author: { id: 'third', name: '访客' } }, SECOND);
  db.db.prepare('UPDATE comments SET first_collected_at=?').run('2026-11-18T04:00:00.000Z');
  db.db.prepare('UPDATE comments SET first_collected_at=? WHERE cid=?').run('2026-11-17T04:00:00.000Z', 'elsewhere');
  db.setWorkCollection(ID, { status: 'partial', flags: ['reply_limit'] });
}

test('comment queries preserve hierarchy, work identity, filters and bounded pages', t => {
  const { db } = setup(t); seedComments(db);
  assert.equal(db.countComments({ level: 'primary' }), 2);
  assert.equal(db.countComments({ level: 'reply' }), 1);
  assert.equal(db.countComments({ workId: ID, q: '问题' }), 2);
  assert.equal(db.countComments({ account: 'reader' }), 1);
  assert.equal(db.countComments({ since: '2026-11-18T00:00:00Z' }), 2);
  const reply = db.queryComments({ workId: ID, level: 'reply' })[0];
  assert.equal(reply.parent_cid, 'root'); assert.equal(reply.root_comment_id, 'root');
  assert.equal(reply.reply_to_comment_id, 'root'); assert.equal(reply.work_url, workUrl(ID));
  assert.equal(reply.likes, 0); assert.equal(reply.collection_status, 'partial');
  assert.deepEqual(reply.incomplete_flags, ['reply_limit']);
  assert.equal(db.queryComments({ limit: 1, offset: 2 }).length, 1);
  assert.equal(db.queryComments({ account: "' OR 1=1 --" }).length, 0);
});

async function serve(t, { db, runner, service }, exchange = {}) {
  const server = startServer({ db, runner, importService: service, bitableExchange: exchange,
    config: { server: { port: 0, apiToken: 'isolated-import-test' } }, log: { log() {} } });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('local HTTP import routes preview/remap/get/list/commit and forward source rows to writeback', async t => {
  const fixture = setup(t); const { service } = fixture;
  const artifact = { kind: 'bitable', source: { appToken: 'appTest', tableId: 'tblTest' }, columns: [{ key: 'id', label: '作品ID' }],
    rawRows: [{ rowNumber: 1, recordId: 'recTest', cells: { id: { kind: 'text', value: ID } } }] };
  service.bitable = { async readSource() { return artifact; } };
  let forwarded;
  const base = await serve(t, fixture, { async previewWriteback(body, sourceImport) { forwarded = sourceImport; return { id: 'plan', importId: body.importId }; } });
  const response = await fetch(base + '/imports/excel/preview', post(await upload()));
  assert.equal(response.status, 201); const first = await response.json();
  const remap = await fetch(base + `/imports/${first.id}/remap`, post({ sheet: '第二张', headerRow: 2 }));
  assert.equal(remap.status, 201); const second = await remap.json(); assert.notEqual(first.id, second.id);
  assert.equal((await (await fetch(base + `/imports/${second.id}`, { headers })).json()).rows[0].workId, THIRD);
  const committed = await fetch(base + `/imports/${second.id}/commit`, post({}));
  assert.equal(committed.status, 202); const job = await committed.json();
  assert.equal((await (await fetch(base + `/imports/${second.id}/commit`, post({}))).json()).jobId, job.jobId);
  assert.equal((await (await fetch(base + '/imports', { headers })).json()).imports.length, 2);
  const bitable = await (await fetch(base + '/imports/bitable/preview', post({ url: 'https://fixture.feishu.cn/base/appTest?table=tblTest' }))).json();
  assert.equal((await fetch(base + '/writebacks/preview', post({ importId: bitable.id, workIdField: 'id', fields: { aweme_id: 'id' } }))).status, 201);
  assert.deepEqual(forwarded.rawRows, artifact.rawRows);
  assert.equal(forwarded.rows[0].recordId, 'recTest');
  assert.equal((await fetch(base + '/imports')).status, 401);
  assert.equal((await fetch(base + `/imports/${first.id}/commit`, post({ surprise: true }))).status, 400);
  assert.equal((await fetch(base + '/imports/excel/preview', { ...post(await upload()), headers: { ...post({}).headers, Origin: 'https://outside.example' } })).status, 403);
  assert.equal((await fetch(base + '/imports/excel/preview', post({ filename: 'big.xlsx', contentBase64: 'A'.repeat(3 * 1024 * 1024) }))).status, 413);
});

test('local HTTP accounts/comments filters and CSV expose nulls, replies and share counts', async t => {
  const fixture = setup(t); seedComments(fixture.db); const base = await serve(t, fixture);
  const accounts = await (await fetch(base + '/accounts?source=internal&q=handle-author-a&limit=1', { headers })).json();
  assert.equal(accounts.total, 1); assert.equal(accounts.accounts[0].works_count, 1);
  const comments = await (await fetch(base + `/comments?workId=${ID}&level=reply&since=2026-11-18&account=reply-reader`, { headers })).json();
  assert.equal(comments.total, 1); assert.equal(comments.comments[0].cid, 'reply');
  const csv = await (await fetch(base + `/comments?workId=${ID}&format=csv&limit=1`, { headers })).text();
  assert.equal(csv.split('\r\n').length, 3);
  for (const content of ['一级评论ID', '回复目标ID', '评论者昵称', '评论点赞量', "'=回复问题", 'reply_limit']) assert.ok(csv.includes(content), content);
  const works = await (await fetch(base + '/works?format=csv', { headers })).text();
  const rows = works.replace(/^\ufeff/, '').split('\r\n').map(r => r.split(','));
  const shareColumn = rows[0].indexOf('分享量'); assert.notEqual(shareColumn, -1);
  assert.equal(rows.find(row => row[0] === ID)[shareColumn], '0');
  assert.equal(rows.find(row => row[0] === SECOND)[shareColumn], '7');
  for (const query of ['/accounts?source=bad', '/accounts?limit=0', '/comments?level=bad', '/comments?workId=no', '/comments?since=2026-02-30', '/comments?since=2026-11-19&until=2026-11-18']) {
    assert.equal((await fetch(base + query, { headers })).status, 400, query);
  }
});

test('global comment CSV exports all filtered pages rather than only the JSON page size', async t => {
  const fixture = setup(t); const { db } = fixture;
  db.upsertWork(video(ID), { source: 'internal' });
  db.transaction(() => { for (let i = 0; i < 1003; i++) db.insertComment({ id: `page-${String(i).padStart(4, '0')}`, text: '导出分页' }, ID); });
  const base = await serve(t, fixture);
  const json = await (await fetch(base + `/comments?workId=${ID}&limit=2&offset=1000`, { headers })).json();
  assert.equal(json.total, 1003); assert.equal(json.comments.length, 2);
  const csv = await (await fetch(base + `/comments?workId=${ID}&format=csv&limit=2&offset=1000`, { headers })).text();
  assert.equal(csv.split('\r\n').length, 1004); assert.ok(csv.includes('page-0000')); assert.ok(csv.includes('page-1002'));
});
