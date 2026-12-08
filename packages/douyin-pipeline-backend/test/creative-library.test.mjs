import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { startServer } from '../src/server.mjs';
import { createHandler } from '../../dsh-douyin-pipeline/lib/index.js';

test('original download history, range previews, link analysis and editable clone cross the actual dashboard proxy', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'creative-workbench-'));
  const db = openDb(dir);
  const file = path.join(dir, 'demo reference.mp4');
  await writeFile(file, Buffer.from('0123456789'));
  const work = '7000000001234567890', url = 'https://www.douyin.com/video/' + work;
  const row = db.insertDownload({ work_id: work, source_url: url, channel: 'ddr', status: 'completed', file_path: file, file_name: '已下载.mp4', mime_type: ' VIDEO/MP4; codecs=avc1', bytes: 10 });
  db.insertDownload({ work_id: null, source_url: url, channel: 'ddr', status: 'failed', error: 'missing', file_name: '旧记录.mp4' });
  let finish, calls = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  const backend = startServer({ config: { server: { port: 0 }, collector: {}, dataDir: dir }, db, runner: {},
    log: { log() {} }, breakdownAnalyzer: async ({ filePath, workDir, title, sourceUrl }) => {
      calls++; assert.equal(filePath, file); await gate;
      await mkdir(workDir, { recursive: true }); await writeFile(path.join(workDir, 'frame-001.jpg'), 'frame');
      return { title, sourceUrl, duration: 3, width: 160, height: 90, warnings: [], shots: [{ id: 1, start: 0, end: 3, frame: 'frame-001.jpg', visual: '测试帧' }] };
    } });
  await once(backend, 'listening');
  const oldBase = process.env.PIPELINE_BASE_URL;
  process.env.PIPELINE_BASE_URL = 'http://127.0.0.1:' + backend.address().port;
  const proxy = createServer(createHandler()).listen(0, '127.0.0.1'); await once(proxy, 'listening');
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  const api = origin + '/douyin-pipeline/api';
  const get = pathname => fetch(api + pathname);
  const post = (pathname, body) => fetch(api + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Douyin-Request': 'workbench' }, body: JSON.stringify(body) });
  t.after(async () => {
    finish(); backend.stopCreativeWork();
    for (const server of [proxy,backend]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (oldBase === undefined) delete process.env.PIPELINE_BASE_URL; else process.env.PIPELINE_BASE_URL = oldBase;
    db.close(); await rm(dir, { recursive:true, force:true });
  });
  const page = await (await get('/materials?limit=1&offset=1')).json();
  assert.equal(page.total, 2); assert.equal(page.items.length, 1);
  const { items } = await (await get('/materials?kind=video&q=' + encodeURIComponent('已下载'))).json();
  assert.deepEqual(items.map(item => item.download_id), [row.download_id]);
  assert.equal(items[0].available, true); assert.equal('file_path' in items[0], false);
  const media = '/downloads/' + row.download_id + '/preview';
  const partial = await fetch(api + media, { headers: { Range:'bytes=1-4' } });
  assert.equal(partial.status, 206); assert.equal(partial.headers.get('content-range'), 'bytes 1-4/10'); assert.equal(await partial.text(), '1234');
  const head = await fetch(api + media,{ method: 'HEAD' }); assert.equal(head.headers.get('content-length'), '10');
  assert.equal((await fetch(api + media,{ headers: { Range:'bytes=50-' } })).status, 416);
  assert.equal((await post('/breakdowns', { url: 'https://example.com/bad' })).status, 400);
  assert.equal((await post('/breakdowns', { url, useVision: true })).status, 409);
  const submitted = await post('/breakdowns', { url }); assert.equal(submitted.status, 202);
  const id = (await submitted.json()).breakdown.id;
  const repeated = await (await post('/breakdowns', { url })).json(); assert.equal(repeated.breakdown.id, id);
  finish();
  const one = '/breakdowns/' + id;
  let detail;
  for (let attempt = 0; attempt < 60; attempt++) {
    detail = (await (await get(one)).json()).breakdown;
    if (!['queued','downloading','analyzing'].includes(detail.status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(detail.status, 'completed', detail.error); assert.equal(calls, 1);
  assert.equal(detail.downloadId,row.download_id);
  assert.equal(await (await get(one + '/assets/frame-001.jpg')).text(), 'frame');
  assert.equal((await get(one + '/assets/other.jpg')).status, 404);
  assert.match(await (await get(one + '/VIDEO.md')).text(), /测试帧/);
  const generated = await post(one + '/clone', { title: '我的剪辑', brief: '换成新画面' });
  assert.equal(generated.status, 201); assert.equal((await generated.json()).clone.title, '我的剪辑');
  const exported = await get(one + '/clone.fcpxml');
  assert.match(exported.headers.get('content-disposition'), /attachment/);
  assert.match(await exported.text(), /demo%20reference\.mp4/);
  await rm(file);
  assert.equal((await get(media)).status, 410);
  assert.equal((await post(one + '/clone', {})).status, 409);
  assert.equal((await (await get('/materials?kind=video')).json()).items[0].available, false);
});

test('a stalled response body times out after headers without imposing a playback duration limit', async t => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'video/mp4' });
    response.flushHeaders();
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const previous = process.env.PIPELINE_BASE_URL;
  process.env.PIPELINE_BASE_URL = 'http://127.0.0.1:' + upstream.address().port;
  t.after(async () => {
    if (previous === undefined) delete process.env.PIPELINE_BASE_URL; else process.env.PIPELINE_BASE_URL = previous;
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  });
  const { requestPipelineRaw } = await import('../../dsh-douyin-pipeline/lib/pipeline.js');
  const { stream } = await requestPipelineRaw('GET', '/downloads/test/preview', { stream: true, timeoutMs: 100 });
  await assert.rejects(stream.getReader().read(), /stalled|Timeout/i);
});

test('a temporary failure recording an analysis error cannot poison later queue entries', async t => {
  const { BreakdownJobs } = await import('../src/breakdownJobs.mjs');
  const dir = await mkdtemp(path.join(tmpdir(),'creative-db-recovery-'));
  const db = openDb(dir), filePath = path.join(dir,'source.mp4');
  await writeFile(filePath, 'fixture');
  const url = 'https://www.douyin.com/video/7000000000000000000';
  const row = db.insertDownload({ work_id:'7000000000000000000', source_url:url, status:'completed', channel:'ddr', file_name:'source.mp4', file_path:filePath, mime_type:'video/mp4' });
  let fail = true;
  const jobs = new BreakdownJobs({ db, config:{dataDir:dir}, downloads: {get: id => db.getDownload(id)}, analyze: async () => {
    if (fail) throw new Error('测试解码失败');
    return { shots: [] };
  } });
  t.after(async () => { await jobs.stop(); db.close(); await rm(dir,{recursive:true,force:true}); });
  db.db.exec("CREATE TRIGGER simulated_fault BEFORE UPDATE OF status ON video_breakdowns WHEN new.status='failed' BEGIN SELECT RAISE(ABORT,'test storage fault'); END");
  const first = await jobs.submit({downloadId:row.download_id}); await jobs.queue;
  await assert.rejects(jobs.submit({downloadId:row.download_id}), err => err.status === 503);
  db.db.exec('DROP TRIGGER simulated_fault');
  fail = false;
  const second = await jobs.submit({downloadId:row.download_id}); await jobs.queue;
  assert.equal(jobs.get(first.id).status,'failed'); assert.equal(jobs.get(second.id).status,'completed');
});
