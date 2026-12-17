import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { CollectorClient } from '../src/collector.mjs';
import { DownloadService } from '../src/downloadService.mjs';
import { openDb } from '../src/db.mjs';
import { startServer } from '../src/server.mjs';
import { buildStoryboard } from '../src/creatorStoryboard.mjs';
import { CreatorWorkspace } from '../src/creatorWorkspace.mjs';
import { createHandler } from '../../dsh-douyin-pipeline/lib/index.js';

const profile = {
  name: '山栖', product: '折叠桌', audience: '露营新手', benefit: '便携收纳',
  goal: '咨询', keywords: ['露营'], avoid: ['全网第一'], revision: 0,
};
const idea = { title: '第一次露营，折叠桌怎么选？', source: { kind: 'brand', label: '选购指南' } };
const makeDraft = ({ title, shots, audioId, revision }) => ({ title, shots, audioId, revision });
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function fixture(t, { bridge, runner = {}, config = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'brand-projects-'));
  const db = openDb(dir);
  const previous = process.env.PIPELINE_BASE_URL;
  const backend = startServer({ db, config: { server: { port: 0 }, collector: {}, dataDir: dir, ...config }, runner, log: { log() {} } });
  await once(backend, 'listening');
  process.env.PIPELINE_BASE_URL = 'http://127.0.0.1:' + backend.address().port;
  const proxy = createServer(createHandler({ llmBridge: bridge })).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  t.after(async () => {
    await backend.stopCreativeWork();
    await Promise.all([stop(proxy), stop(backend)]);
    if (previous === undefined) delete process.env.PIPELINE_BASE_URL;
    else process.env.PIPELINE_BASE_URL = previous;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function api(route, method = 'GET', body, code = 200, headers = {}) {
    const res = await fetch(origin + '/douyin-pipeline/api' + route, {
      method, body: JSON.stringify(body),
      headers: { Origin: origin, 'X-Douyin-Request': process.env.WORKBENCH_WRITE_TOKEN || 'workbench', 'Content-Type': 'application/json', ...headers },
    });
    const data = await res.json();
    assert.equal(res.status, code, `${method} ${route} ${data.message || ''}`);
    return data;
  }
  return { db, dir, api };
}

test('创作台空库起稿、跨重启续做、快照和版本冲突均通过实际 DSH 代理', async t => {
  const { api, db, dir } = await fixture(t);
  assert.deepEqual(await api('/creator'), { brand: null, projects: [] });
  await api('/creator/projects', 'POST', idea, 409);
  await api('/creator/brand', 'POST', profile, 403, { 'X-Douyin-Request': 'wrong' });
  await api('/creator/brand', 'POST', { ...profile, audience: ' ' }, 400);
  await api('/creator/brand', 'POST', { ...profile, keywords: ['x'.repeat(31)] }, 400);
  await api('/creator/brand', 'POST', { ...profile, baseUrl: 'ignored' }, 400);
  const { brand } = await api('/creator/brand', 'POST', profile);
  assert.equal(brand.revision, 1);
  await api('/creator/brand', 'POST', profile, 409);
  const { project } = await api('/creator/projects', 'POST', idea, 201);
  const route = '/creator/projects/' + project.id;
  assert.deepEqual(project.brand, brand);
  assert.equal(project.shots.length, 5);
  assert.match(project.shots[2].visual, /配件/);
  assert.ok(project.shots.every(shot => shot.materialId === null));
  assert.equal(project.output, null);
  await api('/creator/brand', 'POST', { ...brand, name: '新品牌' });
  await api(route + '/rewrite', 'POST', { revision: 1 }, 409);
  await api(route, 'PATCH', { ...makeDraft(project), title: '新标题', brand: null }, 400);
  const draft = makeDraft(project);
  for (const seconds of [0, '2', 0.21, 15.1, null]) {
    await api(route, 'PATCH', { ...draft, shots: [{ ...draft.shots[0], seconds }] }, 400);
  }
  await api(route, 'PATCH', { ...draft, shots: draft.shots.map(s => ({ ...s, seconds: 10 })) }, 400);
  await api(route, 'PATCH', { ...draft, title: '全网第一' });
  await api(route, 'PATCH', draft, 409);
  const blocked = await api(route + '/render', 'POST', { revision: 2, layers: [] }, 422);
  assert.equal(blocked.error, 'brand_terms');
  assert.equal(db.listDownloads().length, 0);
  const after = openDb(dir);
  try {
    const dashboard = new CreatorWorkspace({ db: after }).snapshot();
    assert.equal(dashboard.brand.name, '新品牌');
    assert.equal(dashboard.projects[0].brand.name, profile.name);
    assert.equal(dashboard.projects[0].title, '全网第一');
    assert.equal(dashboard.projects[0].revision, 2);
  } finally { after.close(); }
  for (const suffix of ['', '?revision=0', '?revision=-1', '?revision=1.0', '?revision=9007199254740992', '?revision=1&revision=2']) {
    await api(route + suffix, 'DELETE', undefined, 400);
  }
  await api(route + '?revision=2', 'GET', undefined, 400);
  await api(route + '?revision=2', 'PATCH', { ...draft, revision: 2 }, 400);
  const stale = await api(route + '?revision=1', 'DELETE', undefined, 409);
  assert.equal(stale.error, 'revision_conflict');
  assert.equal((await api(route)).project.title, '全网第一');
  await api(route + '?revision=2', 'DELETE');
  await api(route, 'GET', undefined, 404);
});

test('热榜不可用时不填入行业数据，快照和跟踪词可进入选题及原有采集入口', async t => {
  let word;
  const { api } = await fixture(t, { runner: { startKeywordSearch(keyword) {
    word = keyword; return { jobs: [{ jobId: randomUUID(), word }] };
  } } });
  assert.deepEqual(await api('/creator/trends'), { status: 'unavailable', items: [], updatedAt: null });
  await api('/creator/trends?refresh=no', 'GET', undefined, 400);
  await api('/creator/trends?refresh=1&refresh=0', 'GET', undefined, 400);
  const source = { kind: 'trend', label: '周末露营', rank: 5, index: 800, capturedAt: new Date().toISOString() };
  await api('/creator/brand', 'POST', { ...profile, keywords: [source.label] });
  const { project } = await api('/creator/projects', 'POST', { ...idea, source }, 201);
  assert.deepEqual(project.source, source);
  assert.match(project.shots[1].copy, /周末露营/);
  await api('/jobs/keyword-search', 'POST', { keyword: project.brand.keywords[0] }, 202);
  assert.equal(word, source.label);
});

test('逐镜节奏适配不复制参考片内容，短镜头不跳号，长片按全片节奏压缩', () => {
  const draft = { ...idea, title: '选折叠桌，先问清这三个问题', brand: profile };
  for (let n = 1; n <= 4; n++) {
    const source = Array.from({ length: n }, (_, i) => ({ start: i * 4, end: i * 4 + (i ? 2 : 4), subtitles: '原片字幕' }));
    const shots = buildStoryboard(draft, source);
    assert.equal(shots.length, n);
    assert.ok(shots.every((shot, i) => shot.seconds === (i ? 2 : 4) && shot.copy.length <= shot.seconds * 6));
    assert.doesNotMatch(shots.map(s => s.copy).join(''), /三个问题|第[一二三]问|原片字幕/);
  }
  const short = buildStoryboard({ ...idea, brand: profile }, [{ start: 0, end: 4 }, { start: 4, end: 6 }]);
  assert.equal(short[0].copy, idea.title);
  assert.match(short[1].copy, /尺寸/);
  const source = Array.from({ length: 24 }, (_, i) => ({ start: i * 10, end: i * 10 + (i < 22 ? 2 : 9) }));
  const long = buildStoryboard(draft, source);
  assert.equal(long.length, 12);
  assert.ok(long.at(-1).seconds > long[0].seconds);
  assert.equal(long.reduce((sum, shot) => sum + shot.seconds * 10, 0), 450);
});

test('从完成的拆解改编，素材可搜标签、绑定、防误删、撤销授权、解除引用', async t => {
  const { api, db, dir } = await fixture(t);
  const breakdownId = randomUUID();
  db.db.prepare(`INSERT INTO video_breakdowns(id,source_url,title,status,created_at,report)
    VALUES (?,'','本机原片','analyzing',?,?)`).run(breakdownId, db.now(),
      JSON.stringify({ shots: [{ start: 0, end: 4 }, { start: 4, end: 6 }] }));
  await api('/creator/brand', 'POST', profile);
  const { project } = await api('/creator/projects', 'POST', idea, 201);
  const route = '/creator/projects/' + project.id;
  await api(route + '/adapt', 'POST', { breakdownId, revision: 1 }, 409);
  db.db.prepare("UPDATE video_breakdowns SET status='completed' WHERE id=?").run(breakdownId);
  const { project: adapted } = await api(route + '/adapt', 'POST', { breakdownId, revision: 1 });
  assert.deepEqual(adapted.shots.map(s => s.seconds), [4, 2]);
  assert.equal(adapted.breakdownId, breakdownId);
  const file = path.join(dir, 'downloads', 'photo.png');
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'test metadata only');
  const { download_id: id } = db.insertDownload({ source_url: '', status: 'completed', file_name: 'photo.png', file_path: file, mime_type: 'image/png' });
  const draft = makeDraft(adapted);
  draft.shots[0].materialId = id;
  await api(route, 'PATCH', draft, 409);
  const metadata = '/creator/media/' + id;
  const original = (await api('/materials?q=' + id)).items[0];
  assert.match(original.metadataVersion, /^[a-f0-9]{64}$/);
  assert.equal(original.rights, 'reference');
  const update = { tags: ['自家产品'], rights: 'owned' };
  await api(metadata, 'PATCH', update, 400);
  await api(metadata, 'PATCH', { ...update, metadataVersion: original.metadataVersion });
  const page = await api('/materials?q=' + encodeURIComponent('自家产品'));
  assert.equal(page.counts.image, 1);
  assert.deepEqual(page.items[0].tags, ['自家产品']);
  assert.equal(page.items[0].rights, 'owned');
  assert.ok(!Object.hasOwn(page.items[0], 'file_path'));
  assert.ok(!Object.hasOwn(page.items[0], 'sha256'));
  const { metadataVersion } = page.items[0];
  assert.notEqual(metadataVersion, original.metadataVersion);
  await api(route, 'PATCH', draft);
  await api('/downloads/' + id, 'DELETE', undefined, 409);
  await api(metadata, 'PATCH', { metadataVersion, tags: ['自家产品'], rights: 'reference' });
  const conflict = await api(metadata, 'PATCH', { metadataVersion, tags: ['新标签'], rights: 'owned' }, 409);
  assert.equal(conflict.error, 'creator_media_conflict');
  const current = (await api('/materials?q=' + id)).items[0];
  assert.equal(current.rights, 'reference');
  assert.deepEqual(current.tags, ['自家产品']);
  await api(metadata, 'PATCH', { metadataVersion: current.metadataVersion, tags: [], rights: 'reference' });
  await api(metadata, 'PATCH', { metadataVersion: current.metadataVersion, tags: ['覆盖'], rights: 'reference' }, 409);
  await api(route + '/render', 'POST', { layers: [], revision: 3 }, 409);
  await api(route + '?revision=3', 'DELETE');
  assert.ok(db.getDownload(id));
  await api('/downloads/' + id, 'DELETE');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM creator_media').get().n, 0);
});

test('模型只在显式改写时调用，只返回建议，不暴露素材、不更新分镜', async t => {
  let reads = 0, contextReads = 0;
  const llm = createServer(async (req, res) => {
    reads++;
    let raw = '';
    for await (const part of req) raw += part;
    assert.equal(req.url, '/chat/completions');
    assert.doesNotMatch(raw, /file_path|materialId|audioId|apiKey/);
    const content = JSON.stringify({ texts: Array.from({ length: 5 }, (_, i) => '改写' + i) });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(llm, 'listening');
  t.after(() => stop(llm));
  const bridge = { requestContext() {
    contextReads++;
    return { enabled: true, provider: 'local', model: 'test', apiKey: '', baseUrl: 'http://127.0.0.1:' + llm.address().port };
  } };
  const { api } = await fixture(t, { bridge });
  await api('/creator/brand', 'POST', profile);
  const { project } = await api('/creator/projects', 'POST', idea, 201);
  assert.equal(contextReads, 0);
  const route = '/creator/projects/' + project.id;
  const { shots } = await api(route + '/rewrite', 'POST', { revision: 1 });
  assert.equal(contextReads, 1); assert.equal(reads, 1);
  assert.equal(shots[0].copy, '改写0');
  assert.deepEqual((await api(route)).project, project);
});

test('模拟采集器热榜保留非医美主题、缓存时刻与强制刷新，退出后不回放旧榜', async t => {
  let calls = 0;
  const ddr = createServer((req, res) => {
    const send = body => res.end(JSON.stringify(body));
    if (req.url === '/v1/pairing-code') return send({ code: '1234' });
    if (req.url === '/v1/pair') return send({ token: 'temp' });
    if (req.url === '/v1/status') return send({ browserSource: { credentials: 'ready' }, readPermissions: { videos: true }, account: { id: 'local', nickname: '临时账号' } });
    if (req.url === '/v1/creator/read') {
      calls++;
      return send({ results: [{ data: { current: [{ topic_name: '城市露营', rank: 4, rank_flag: 1, topic_index: calls * 1000 }] } }] });
    }
    res.writeHead(404); send({});
  }).listen(0, '127.0.0.1');
  await once(ddr, 'listening');
  t.after(() => stop(ddr));
  const collector = new CollectorClient({ baseUrl: 'http://127.0.0.1:' + ddr.address().port, requestDelayMs: 0 });
  const { api, db } = await fixture(t, { runner: { collector } });
  const first = await api('/creator/trends');
  assert.equal(first.status, 'ok');
  assert.ok(Date.parse(first.updatedAt));
  assert.deepEqual(first.items, [{ name: '城市露营', rank: 4, trend: 1, index: 1000, board: 'current', category: '' }]);
  assert.deepEqual(await api('/creator/trends'), first);
  assert.equal(calls, 1);
  const refreshed = await api('/creator/trends?refresh=1');
  assert.equal(refreshed.items[0].index, 2000);
  db.setDouyinSignedOut(true);
  assert.deepEqual(await api('/creator/trends'), { status: 'unavailable', items: [], updatedAt: null });
  assert.equal(calls, 2);
});

test('合成版本锁、旧成片保留与素材库移除后的状态可核对', async t => {
  const { api, db, dir } = await fixture(t);
  await api('/creator/brand', 'POST', profile);
  const { project } = await api('/creator/projects', 'POST', idea, 201);
  const route = '/creator/projects/' + project.id;
  const mock = new CreatorWorkspace({ db, media: {
    render() {
      const row = db.insertDownload({ source_url: '', status: 'queued', channel: 'creator_render' });
      return { id: row.download_id };
    },
  } });
  const { output } = mock.render(project.id, { revision: 1, layers: [] });
  assert.equal(output.status, 'queued');
  await api(route + '/render', 'POST', { revision: 1, layers: [] }, 409);
  await api(route, 'PATCH', makeDraft(project), 409);
  await api(route + '?revision=1', 'DELETE', undefined, 409);
  const file = path.join(dir, 'output.mp4');
  await writeFile(file, 'availability test only');
  db.updateDownload(output.id, { status: 'completed', file_path: file });
  const { project: edited } = await api(route, 'PATCH', { ...makeDraft(project), title: '新的选题' });
  assert.equal(edited.revision, 2);
  assert.equal(edited.output.revision, 1);
  assert.equal(edited.output.available, true);
  assert.ok(!JSON.stringify(edited).includes(dir));
  await api('/downloads/' + output.id, 'DELETE');
  const { project: missing } = await api(route);
  assert.equal(missing.output.available, false);
  assert.match(missing.output.error, /删除/);
});

test('重排和文件替换原子撤回授权，保留标签且不影响新合成的首个文件', async t => {
  const { api, db, dir } = await fixture(t);
  const workId = '7000000001234567890';
  const service = new DownloadService({ db, config: { dataDir: dir } });
  const file = path.join(dir, 'downloads', 'original.mp4');
  await writeFile(file, 'test bytes');
  const row = db.insertDownload({ source_url: '', work_id: workId, status: 'completed',
    file_path: file, mime_type: 'video/mp4', bytes: 10, sha256: 'first' });
  const id = row.download_id;
  const version = async () => (await api('/materials?q=' + id)).items[0].metadataVersion;
  const approve = (metadataVersion, expected = 200) => api('/creator/media/' + id, 'PATCH', { metadataVersion, rights: 'licensed', tags: ['户外'] }, expected);
  const rights = () => db.db.prepare('SELECT rights FROM creator_media WHERE download_id=?').get(id).rights;
  await approve(await version());
  db.updateDownload(id, { file_name: '新标题.mp4' });
  const oldVersion = await version();
  assert.equal(rights(), 'licensed');
  for (const change of [{ sha256: null }, { sha256: 'changed' }, { bytes: 12 }, { file_path: null }, { status: 'queued' }]) {
    assert.throws(() => db.transaction(() => {
      db.updateDownload(id, change);
      assert.equal(rights(), 'reference');
      throw new Error('rollback both updates');
    }), /rollback both/);
    assert.equal(rights(), 'licensed');
    assert.equal(db.getDownload(id).sha256, 'first');
  }
  await rm(file);
  const submitted = await service.enqueue({ workId });
  assert.equal(submitted.download_id, id);
  await service.idle();
  assert.equal(rights(), 'reference');
  await writeFile(file, 'replacement');
  db.updateDownload(id, { status: 'completed', file_path: file, bytes: 11, sha256: 'second' });
  const { items } = await api('/materials?q=' + id);
  assert.equal(items[0].rights, 'reference');
  assert.deepEqual(items[0].tags, ['户外']);
  await approve(oldVersion, 409);
  db.updateDownload(id, { sha256: 'third' });
  await approve(items[0].metadataVersion, 409);
  assert.equal(rights(), 'reference');
  await api('/creator/brand', 'POST', profile);
  const { project } = await api('/creator/projects', 'POST', idea, 201);
  project.shots[0].materialId = id;
  const rejected = await api('/creator/projects/' + project.id, 'PATCH', makeDraft(project), 409);
  assert.equal(rejected.error, 'creator_rights_required');
  const output = db.insertDownload({ source_url: '', channel: 'creator_render', status: 'queued' }).download_id;
  db.db.prepare("INSERT INTO creator_media(download_id,rights,tags) VALUES(?,'owned','[]')").run(output);
  db.updateDownload(output, { status: 'running' });
  db.updateDownload(output, { status: 'completed', file_path: 'first-output.mp4', sha256: 'new', bytes: 10 });
  assert.equal(db.db.prepare('SELECT rights FROM creator_media WHERE download_id=?').get(output).rights, 'owned');
});
