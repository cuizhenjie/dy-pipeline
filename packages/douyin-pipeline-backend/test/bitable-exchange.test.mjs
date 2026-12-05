import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { BitableClient } from '../src/bitable.mjs';
import { BitableSync } from '../src/syncBitable.mjs';
import { BitableExchange } from '../src/bitableExchange.mjs';

const URL = 'https://example.feishu.cn/base/appExample?table=tblOne&view=vewOne';
const config = { bitable: { manualEnabled: true, enabled: false, appId: 'test-app', appSecret: 'test-secret', autoPush: false } };
const schema = [
  { field_id: 'fldId', field_name: '作品ID', type: 1 },
  { field_id: 'fldLikes', field_name: '赞', type: 2 },
  { field_id: 'fldShare', field_name: '分享数', type: 2 },
  { field_id: 'fldTime', field_name: '时间', type: 5 },
  { field_id: 'fldStatus', field_name: '状态', type: 1 },
  { field_id: 'fldSource', field_name: '分享口令', type: 1 },
  { field_id: 'fldURL', field_name: '网页地址', type: 15 },
  { field_id: 'fldNote', field_name: '备注', type: 1 },
];
const remoteRow = (id, work = '12345678') => ({ record_id: id, fields: { '作品ID': [{ text: work }], '赞': 9, '分享数': 3, '备注': [{ text: '运营备注' }] } });
function setup(t, rows = [remoteRow('rec1')]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bitable-exchange-'));
  const db = openDb(dir);
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
  const state = { fields: structuredClone(schema), rows: structuredClone(rows), tables: [{ table_id: 'tblOne', name: '作品' }], writes: [], reads: [], failWrite: false, unreadable: false };
  const clientFactory = cfg => ({
    async resolveWiki(token) { state.wiki = token; return 'appExample'; },
    async listTables() { return structuredClone(state.tables); },
    async listFields() { return structuredClone(state.fields); },
    async listAllRecords(table, fields, options) {
      state.reads.push({ app: cfg.appToken, table, fields, options });
      if (state.unreadable) throw new Error('unreachable');
      if (state.rows.length > options.maxRecords) throw new Error('too_many_rows');
      return structuredClone(state.rows);
    },
    async batchUpdate(table, records) {
      if (state.beforeWrite) await state.beforeWrite();
      state.writes.push(structuredClone(records));
      if (state.failWrite) throw new Error('connection lost before result');
      for (const record of records) {
        const row = state.rows.find(r => r.record_id === record.record_id);
        for (const [name, value] of Object.entries(record.fields)) {
          row.fields[name] = typeof value === 'string' ? [{ text: value }] : value;
        }
      }
      if (state.afterWrite) await state.afterWrite();
    },
  });
  const exchange = new BitableExchange({ config, db, clientFactory });
  const addWork = (id = '12345678', stats = { diggCount: 0, shareCount: null }) => db.upsertWork({ videoId: id, title: '测试', stats }, { source: 'internal' });
  return { db, dir, state, exchange, clientFactory, addWork };
}
const request = overrides => ({ url: URL, workIdField: 'fldId', fields: { digg_count: 'fldLikes', share_count: 'fldShare' }, workIds: ['12345678'], ...overrides });

test('manual integration works without a default app token; status never exposes credentials', async t => {
  const { exchange, state } = setup(t);
  assert.deepEqual(exchange.status(), { enabled: true, configured: true, autoPush: false });
  const data = await exchange.schema({ url: 'https://example.feishu.cn/wiki/wikiExample?table=tblOne' });
  assert.equal(state.wiki, 'wikiExample'); assert.equal(data.target.appToken, 'appExample');
  assert.equal(JSON.stringify(data).includes('test-secret'), false);
  state.tables.push({ table_id: 'tblTwo', name: '第二张' });
  assert.equal((await exchange.schema({ url: 'https://example.feishu.cn/base/appExample' })).needsTable, true);
  await assert.rejects(exchange.readSource({ url: 'https://example.feishu.cn/base/appExample' }), { code: 'table_required' });
  for (const url of ['http://example.feishu.cn/base/appExample', 'https://example.feishu.cn.evil.test/base/appExample', 'https://user:pass@example.feishu.cn/base/appExample']) {
    await assert.rejects(exchange.schema({ url }), { code: 'invalid_bitable_url' });
  }
});

test('source read retains real cell types, links and field IDs; view and row limit are explicit', async t => {
  const { exchange, state } = setup(t, [{ record_id: 'rec1', fields: { '作品ID': 1234567890123456800, '分享口令': [{ text: '分享' }, { text: '文字' }], '网页地址': { link: 'https://www.douyin.com/video/12345678', text: '作品' } } }]);
  const source = await exchange.readSource({ url: URL });
  assert.equal(source.rawRows[0].cells.fldId.kind, 'number');
  assert.equal(source.rawRows[0].cells.fldSource.value, '分享文字');
  assert.equal(source.rawRows[0].cells.fldURL.hyperlink, 'https://www.douyin.com/video/12345678');
  assert.equal(state.reads[0].options.viewId, 'vewOne'); assert.equal(state.reads[0].options.maxRecords, 1000);
  state.rows = Array.from({ length: 1001 }, (_, i) => remoteRow(`rec${i}`));
  await assert.rejects(exchange.readSource({ url: URL }), /too_many_rows/);
});

test('all duplicate ID rows update, zero is written, unknown metrics and unrelated columns are preserved', async t => {
  const { exchange, state, addWork } = setup(t, [remoteRow('rec1'), remoteRow('rec2'), remoteRow('rec3', '99999999')]);
  addWork();
  const p = await exchange.previewWriteback(request({ workIds: ['12345678', '88888888'] }));
  assert.equal(state.writes.length, 0); assert.equal(p.counts.matchedRows, 2); assert.equal(p.counts.unmatched, 1);
  assert.deepEqual(p.rows[0].after, { fldLikes: 0 });
  const result = await exchange.executeWriteback(p.id);
  assert.equal(result.status, 'completed'); assert.equal(result.counts.updated, 2);
  assert.equal(state.rows[0].fields['赞'], 0); assert.equal(state.rows[0].fields['分享数'], 3);
  assert.deepEqual(state.rows[0].fields['备注'], [{ text: '运营备注' }]);
  assert.equal(state.rows[2].fields['赞'], 9);
  assert.deepEqual(await exchange.executeWriteback(p.id), result); assert.equal(state.writes.length, 1);
});

test('preview freezes local metrics, and does not read newer local values during execute', async t => {
  const { exchange, addWork, state } = setup(t); addWork('12345678', { diggCount: 12 });
  const p = await exchange.previewWriteback(request()); addWork('12345678', { diggCount: 45 });
  await exchange.executeWriteback(p.id); assert.equal(state.rows[0].fields['赞'], 12);
});

for (const mutation of ['value', 'schema', 'matching-set', 'identity']) {
  test(`remote ${mutation} changes cause conflict before any write`, async t => {
    const { exchange, addWork, state } = setup(t); addWork();
    const p = await exchange.previewWriteback(request());
    if (mutation === 'value') state.rows[0].fields['赞'] = 800;
    if (mutation === 'schema') state.fields[1].field_name = '改名';
    if (mutation === 'matching-set') state.rows.push(remoteRow('recNew'));
    if (mutation === 'identity') state.rows[0].fields['作品ID'] = [{ text: '87654321' }];
    await assert.rejects(exchange.executeWriteback(p.id), { status: 409 });
    assert.equal(state.writes.length, 0); assert.equal(exchange.getWriteback(p.id).status, 'conflict');
  });
}

test('invalid and readonly mappings fail before creating a plan', async t => {
  const { exchange, state } = setup(t);
  await assert.rejects(exchange.previewWriteback(request({ fields: { digg_count: 'fldStatus' } })), { code: 'invalid_field_type' });
  await assert.rejects(exchange.previewWriteback(request({ fields: { digg_count: 'fldLikes', share_count: 'fldLikes' } })), { code: 'invalid_mapping' });
  state.fields[1].is_read_only = true;
  await assert.rejects(exchange.previewWriteback(request()), { code: 'invalid_field_type' });
});

test('ambiguous write is persisted and cannot be replayed; readback can confirm a lost response', async t => {
  const { exchange, addWork, state } = setup(t); addWork(); state.failWrite = true;
  const p = await exchange.previewWriteback(request());
  assert.equal((await exchange.executeWriteback(p.id)).status, 'uncertain');
  await assert.rejects(exchange.executeWriteback(p.id), { status: 409 }); assert.equal(state.writes.length, 1);
  state.failWrite = false; state.afterWrite = () => { throw new Error('lost response after commit'); };
  const second = await exchange.previewWriteback(request());
  assert.equal((await exchange.executeWriteback(second.id)).status, 'completed');
});

test('persisted executing plan becomes uncertain after restart, with no writes or replay', async t => {
  const { exchange, db, clientFactory, state, addWork } = setup(t); addWork();
  const p = await exchange.previewWriteback(request());
  db.db.prepare("UPDATE bitable_writebacks SET status='executing' WHERE id=?").run(p.id);
  const restored = new BitableExchange({ config, db, clientFactory });
  assert.equal(restored.getWriteback(p.id).status, 'uncertain');
  assert.equal(restored.getWriteback(p.id).rows[0].status, 'uncertain');
  await assert.rejects(restored.executeWriteback(p.id), { status: 409 }); assert.equal(state.writes.length, 0);
});

test('execute is exclusive and same-table previews cannot overwrite a newer completed write', async t => {
  const { exchange, state, addWork } = setup(t); addWork();
  const a = await exchange.previewWriteback(request()); const b = await exchange.previewWriteback(request());
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  state.afterWrite = () => { entered(); return new Promise(resolve => { release = resolve; }); };
  const running = exchange.executeWriteback(a.id); await started;
  await assert.rejects(exchange.executeWriteback(a.id), { status: 409 });
  const second = exchange.executeWriteback(b.id); release();
  await running; await assert.rejects(second, { status: 409 }); assert.equal(state.writes.length, 1);
});

async function sourceImport(exchange, state) {
  for (const row of state.rows) { row.fields['作品ID'] = null; row.fields['分享口令'] = [{ text: `分享 https://v.douyin.com/test-${row.record_id}/` }]; }
  const source = await exchange.readSource({ url: URL });
  return { id: 'source-batch', ...source, mapping: { workUrl: 'fldSource' },
    rows: source.rawRows.map((row, i) => ({ rowNumber: row.rowNumber, recordId: row.recordId, workId: '12345678', status: i ? 'duplicate' : 'valid' })) };
}

test('source batch can fill empty identity and URL before collection, preserving share text and duplicate rows', async t => {
  const { exchange, state } = setup(t, [remoteRow('rec1'), remoteRow('rec2')]);
  const source = await sourceImport(exchange, state);
  const body = { importId: source.id, workIdField: 'fldId', fields: { aweme_id: 'fldId', url: 'fldURL', digg_count: 'fldLikes' } };
  const p = await exchange.previewWriteback(body, source);
  assert.equal(p.counts.ready, 2); assert.equal(p.rows[0].after.fldLikes, undefined);
  const beforeShare = structuredClone(state.rows.map(r => r.fields['分享口令']));
  assert.equal((await exchange.executeWriteback(p.id)).counts.updated, 2);
  assert.deepEqual(state.rows[0].fields['作品ID'], [{ text: '12345678' }]);
  assert.equal(state.rows[0].fields['网页地址'].link, 'https://www.douyin.com/video/12345678');
  assert.deepEqual(state.rows.map(r => r.fields['分享口令']), beforeShare);
  await assert.rejects(exchange.previewWriteback({ ...body, url: URL }, source), { code: 'import_target_is_frozen' });
  await assert.rejects(exchange.previewWriteback({ ...body, fields: { url: 'fldSource' } }, source), { code: 'invalid_mapping' });
});

for (const mutation of ['share', 'id', 'set']) {
  test(`source batch ${mutation} changes refuse identity bootstrap`, async t => {
    const { exchange, state } = setup(t); const source = await sourceImport(exchange, state);
    const p = await exchange.previewWriteback({ importId: source.id, workIdField: 'fldId', fields: { aweme_id: 'fldId' } }, source);
    if (mutation === 'share') state.rows[0].fields['分享口令'] = [{ text: '另一个作品' }];
    if (mutation === 'id') state.rows[0].fields['作品ID'] = [{ text: '99999999' }];
    if (mutation === 'set') state.rows.push(remoteRow('recNew'));
    await assert.rejects(exchange.executeWriteback(p.id), { status: 409 }); assert.equal(state.writes.length, 0);
  });
}

test('client uses official query pagination and preserves view filters; rejects repeated cursor and row overflow', async () => {
  const client = new BitableClient({ appToken: 'appTest' }); const calls = [];
  client.api = async (url, options) => { calls.push({ url, options }); return calls.length === 1
    ? { items: [{ record_id: 'rec1' }], has_more: true, page_token: 'next token' }
    : { items: [{ record_id: 'rec2' }], has_more: false }; };
  const rows = await client.listAllRecords('tblTest', ['作品ID'], { viewId: 'vewTest', maxRecords: 2 });
  assert.equal(rows.length, 2); assert.match(calls[1].url, /page_size=500&page_token=next%20token/);
  assert.deepEqual(calls[0].options.body, { field_names: ['作品ID'], view_id: 'vewTest' });
  let counter = 0;
  client.api = async () => ({ items: [{ record_id: `rec${counter++}` }], has_more: true, page_token: 'same' });
  await assert.rejects(client.listAllRecords('tblTest'), { code: 'incomplete_pagination' });
  client.api = async () => ({ items: [{ record_id: 'rec1' }, { record_id: 'rec2' }], has_more: false });
  await assert.rejects(client.listAllRecords('tblTest', [], { maxRecords: 1 }), { code: 'too_many_rows' });
});

test('batch creation returns record IDs and batch update is serial with a 500 row limit', async () => {
  const client = new BitableClient({ appToken: 'appTest' }); const sizes = []; let active = 0;
  client.api = async (url, { body }) => {
    assert.equal(active++, 0); await Promise.resolve(); sizes.push(body.records.length); active--;
    return { records: body.records.map((r, i) => ({ ...r, record_id: `rec${sizes.length}-${i}` })) };
  };
  assert.equal((await client.batchCreate('tblTest', Array.from({ length: 1001 }, () => ({ fields: {} })))).records.length, 1001);
  assert.deepEqual(sizes.splice(0), [1000, 1]);
  await client.batchUpdate('tblTest', Array.from({ length: 1001 }, (_, i) => ({ record_id: `rec${i}`, fields: {} })));
  assert.deepEqual(sizes, [500, 500, 1]);
});

test('legacy automatic writes are opt-in even when integration enabled', async () => {
  const sync = new BitableSync({ bitable: { enabled: true } }, {}); let called = 0;
  sync.pushWorks = sync.pushJob = async () => { called++; };
  await sync.afterJob('job'); assert.equal(called, 0);
  sync.cfg.autoPush = true; await sync.afterJob('job'); assert.equal(called, 2);
});

test('source identity bootstrap crosses the 500 row boundary and rechecks its own prior updates', async t => {
  const { exchange, state } = setup(t, Array.from({ length: 501 }, (_, i) => remoteRow(`rec${String(i).padStart(4, '0')}`)));
  const source = await sourceImport(exchange, state);
  const p = await exchange.previewWriteback({ importId: source.id, workIdField: 'fldId', fields: { aweme_id: 'fldId', url: 'fldURL' } }, source);
  const done = await exchange.executeWriteback(p.id);
  assert.equal(done.status, 'completed'); assert.equal(done.counts.updated, 501);
  assert.deepEqual(state.writes.map(batch => batch.length), [500, 1]);
});

test('partial remote write reports each row and never retries remaining rows', async t => {
  const { exchange, state, addWork } = setup(t, [remoteRow('rec1'), remoteRow('rec2')]); addWork();
  state.afterWrite = () => { state.rows[1].fields['赞'] = 9; throw new Error('partial response'); };
  const p = await exchange.previewWriteback(request());
  const result = await exchange.executeWriteback(p.id);
  assert.equal(result.status, 'partial'); assert.equal(result.counts.updated, 1); assert.equal(result.counts.uncertain, 1);
  await assert.rejects(exchange.executeWriteback(p.id), { status: 409 }); assert.equal(state.writes.length, 1);
});

test('matching-set changes between sending and reading back are not reported as complete', async t => {
  const { exchange, state, addWork } = setup(t); addWork();
  state.afterWrite = () => { state.rows.push(remoteRow('new-record')); };
  const p = await exchange.previewWriteback(request());
  assert.equal((await exchange.executeWriteback(p.id)).status, 'uncertain');
});

test('expired preview cannot execute; GET remains side-effect free', async t => {
  const { exchange, db, state, addWork } = setup(t); addWork();
  const p = await exchange.previewWriteback(request());
  const stored = JSON.parse(db.db.prepare('SELECT payload FROM bitable_writebacks WHERE id=?').get(p.id).payload);
  stored.expiresAt = new Date(0).toISOString();
  db.db.prepare('UPDATE bitable_writebacks SET payload=? WHERE id=?').run(JSON.stringify(stored), p.id);
  assert.equal(exchange.getWriteback(p.id).status, 'preview');
  await assert.rejects(exchange.executeWriteback(p.id), { status: 410 }); assert.equal(state.writes.length, 0);
});

test('legacy creation associates returned records by work ID, not remote response order', async t => {
  const { db, addWork } = setup(t); addWork('12345678'); addWork('87654321');
  const sync = new BitableSync({ bitable: { enabled: true, pushBatchSize: 100 } }, db);
  sync.tables = { works: 'tblOne' };
  sync.client = {
    async findRecordIds() { return new Map(); },
    async batchCreate(table, records) { return { records: records.map(r => ({ fields: { aweme_id: [{ text: r.fields.aweme_id }] }, record_id: `record-${r.fields.aweme_id}` })).reverse() }; },
  };
  assert.equal(await sync.pushWorks(), 2);
  assert.equal(db.getWork('12345678').bitable_record_id, 'record-12345678');
  assert.equal(db.getWork('87654321').bitable_record_id, 'record-87654321');
});

test('mutation HTTP failure is not automatically replayed by the low-level client', async () => {
  let requests = 0;
  const client = new BitableClient({ appToken: 'appTest' }, { fetchImpl: async () => { requests++; return new Response(JSON.stringify({ code: 99991400 }), { status: 429 }); } });
  client.token = 'synthetic'; client.tokenExpireAt = Date.now() + 60_000;
  await assert.rejects(client.batchUpdate('tblTest', [{ record_id: 'rec1', fields: { number: 0 } }]), { code: 'feishu_99991400' });
  assert.equal(requests, 1);
});

for (const change of ['deleted', 'type', 'readonly', 'identity-type']) {
  test(`execution treats frozen field ${change} drift as 409 conflict`, async t => {
    const { exchange, state, addWork, db } = setup(t); addWork();
    const p = await exchange.previewWriteback(request());
    if (change === 'deleted') state.fields = state.fields.filter(f => f.field_id !== 'fldLikes');
    if (change === 'type') state.fields.find(f => f.field_id === 'fldLikes').type = 1;
    if (change === 'readonly') state.fields.find(f => f.field_id === 'fldLikes').is_read_only = true;
    if (change === 'identity-type') state.fields.find(f => f.field_id === 'fldId').type = 2;
    await assert.rejects(exchange.executeWriteback(p.id), { code: 'writeback_conflict', status: 409 });
    const result = exchange.getWriteback(p.id);
    assert.equal(result.status, 'conflict'); assert.equal(result.rows[0].status, 'conflict');
    assert.equal(state.writes.length, 0);
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM bitable_writeback_targets').get().n, 0);
  });
}

test('two SQLite connections atomically exclude same-target writers, including a newly constructed instance', async t => {
  const { exchange, state, addWork, db, dir, clientFactory } = setup(t); addWork('12345678', { diggCount: 1 });
  const first = await exchange.previewWriteback(request());
  const secondDb = openDb(dir);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  state.beforeWrite = () => { entered(); return gate; };
  const running = exchange.executeWriteback(first.id);
  try {
    await started;
    const second = new BitableExchange({ config, db: secondDb, clientFactory });
    assert.equal(second.getWriteback(first.id).status, 'executing');
    addWork('12345678', { diggCount: 2 });
    const next = await second.previewWriteback(request());
    await assert.rejects(second.executeWriteback(next.id), { code: 'writeback_target_busy', status: 409 });
    assert.equal(second.getWriteback(next.id).status, 'preview');
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM bitable_writeback_targets').get().n, 1);
    assert.equal(state.writes.length, 0);
    release(); await running;
    await assert.rejects(second.executeWriteback(next.id), { code: 'writeback_conflict', status: 409 });
    assert.equal(state.writes.length, 1); assert.equal(state.rows[0].fields['赞'], 1);
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM bitable_writeback_targets').get().n, 0);
    const fresh = await second.previewWriteback(request());
    assert.equal((await second.executeWriteback(fresh.id)).status, 'completed');
    assert.equal(state.rows[0].fields['赞'], 2);
  } finally { release(); await running; secondDb.close(); }
});

test('stale target owner is recovered to uncertain without replaying the plan', async t => {
  const { exchange, state, addWork, db, clientFactory } = setup(t); addWork();
  const p = await exchange.previewWriteback(request());
  db.db.prepare("UPDATE bitable_writebacks SET status='executing' WHERE id=?").run(p.id);
  db.db.prepare('INSERT INTO bitable_writeback_targets VALUES(?,?,?,?)').run('appExample/tblOne', p.id, -1, 'interrupted-owner');
  const restored = new BitableExchange({ config, db, clientFactory });
  assert.equal(restored.getWriteback(p.id).status, 'uncertain');
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM bitable_writeback_targets').get().n, 0);
  await assert.rejects(restored.executeWriteback(p.id), { status: 409 }); assert.equal(state.writes.length, 0);
});
