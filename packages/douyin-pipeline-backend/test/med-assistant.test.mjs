import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient } from '../src/collector.mjs';
import { SoyoungService, SOYOUNG_CATEGORIES } from '../src/soyoungService.mjs';
import { DownloadService } from '../src/downloadService.mjs';
import { MedAiStudio } from '../src/medAiStudio.mjs';
import { startServer } from '../src/server.mjs';

async function setupEnv(t, { collectorBaseUrl = 'http://127.0.0.1:4799' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'med-assistant-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    collector: { baseUrl: collectorBaseUrl, requestDelayMs: 0, searchMaxPages: 2, commentsMaxPages: 2, repliesMaxPagesPerComment: 1, maxCommentsWithReplies: 5, maxWorksPerKeyword: 10 },
    filters: { publishedWithinDays: 15, minDiggCount: 50 },
    bitable: { enabled: false },
    schedule: { enabled: false, timeZone: 'Asia/Shanghai' },
    server: { port: 0 },
    dataDir: dir,
  };
  const db = openDb(dir);
  t.after(() => db.close());
  const collector = new CollectorClient(config.collector);
  const runner = new Runner({ db, collector, config });
  const soyoung = new SoyoungService({ db, runner, allowLoopbackForTest: true });
  soyoung.seedDefaults();
  const downloads = new DownloadService({ db, config, collector });
  const studio = new MedAiStudio({ db, soyoungService: soyoung });
  const server = startServer({ config, db, runner, soyoungService: soyoung, downloadService: downloads, medAiStudio: studio });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { dir, config, db, runner, soyoung, downloads, studio, baseUrl };
}

test('词库分页使用完整筛选总数，重名词条也能稳定翻页', async t => {
  const { db, baseUrl } = await setupEnv(t);
  for (const slug of ['gamma', 'alpha', 'beta']) {
    db.upsertSoyoungItem({ slug, kind: 'product', category: '测试分类', name: '分页样本', origin: 'custom' });
  }
  const url = new URL('/soyoung/items', baseUrl);
  url.search = new URLSearchParams({ kind: 'product', category: '测试分类', q: '分页', limit: 2 });
  const first = await (await fetch(url)).json();
  assert.deepEqual(first.items.map(item => item.slug), ['alpha', 'beta']);
  assert.ok(first.items[0].fission_keywords.length > 0);
  assert.equal(first.total, 3);
  url.searchParams.set('offset', '2');
  const last = await (await fetch(url)).json();
  assert.equal(last.total, 3);
  assert.deepEqual(last.items.map(item => item.slug), ['gamma']);
  url.searchParams.set('kind', 'project');
  assert.deepEqual(await (await fetch(url)).json(), { total: 0, items: [] });
  url.searchParams.set('offset', '-1');
  assert.equal((await fetch(url)).status, 400);
});

test('跨页批量选词优先覆盖每个词条，退出后不会部分执行入库并搜索', async t => {
  const { db, soyoung } = await setupEnv(t);
  const items = soyoung.list().slice(0, 12);
  const slugs = items.map(item => item.slug);
  db.setDouyinSignedOut(true);
  const before = db.listEnabledKeywords().length;
  assert.throws(() => soyoung.seedKeywords({ slugs, autoSearch: true }), { code: 'douyin_signed_out' });
  assert.equal(db.listEnabledKeywords().length, before);
  const result = soyoung.seedKeywords({ slugs });
  assert.deepEqual(result.keywords.slice(0, items.length), items.map(item => item.name));
  assert.ok(result.keywords.length <= 50);
});

test('Soyoung catalog seeds 8 categories, blocks unsafe URLs, stops cleanly on anti-bot, and parses valid HTML/text', async t => {
  const mockSoyoung = createServer((req, res) => {
    if (req.url === '/blocked') {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>安全验证 captcha 请完成滑块</body></html>');
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'https://login.soyoung.com/' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>超声炮抗衰指南 - 新氧百科</title><meta name="description" content="半岛超声炮主打紧致下颌线，痛感较低，注意扫码验真与恢复期。"></head><body><h1>超声炮Pro</h1></body></html>');
  });
  await new Promise(resolve => mockSoyoung.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { mockSoyoung.closeAllConnections?.(); mockSoyoung.close(resolve); }));
  const mockOrigin = `http://127.0.0.1:${mockSoyoung.address().port}`;

  const env = await setupEnv(t);
  const seeded = env.soyoung.list();
  assert.ok(seeded.length >= 20);
  const categories = new Set(seeded.map(i => i.category));
  for (const cat of SOYOUNG_CATEGORIES) assert.ok(categories.has(cat), `missing category ${cat}`);

  // SSRF / non-soyoung domain rejected
  await assert.rejects(() => env.soyoung.parseFromUrlOrText({ url: 'https://evil.example/itemk' }), err => err.status === 400);

  // Anti-bot stops safely with 422
  const blockedRes = await fetch(`${env.baseUrl}/soyoung/parse`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${mockOrigin}/blocked` }),
  });
  assert.equal(blockedRes.status, 422);
  const blockedBody = await blockedRes.json();
  assert.equal(blockedBody.blockedByAntiBot, true);

  const redirectRes = await fetch(`${env.baseUrl}/soyoung/parse`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${mockOrigin}/redirect` }),
  });
  assert.equal(redirectRes.status, 422);

  // Valid HTML parse + text parse + fission seed
  const okRes = await fetch(`${env.baseUrl}/soyoung/parse`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${mockOrigin}/itemk`, kind: 'project', category: '光电抗衰' }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.item.name, '超声炮Pro');
  assert.equal(okBody.item.origin, 'soyoung_web');

  const seedRes = await fetch(`${env.baseUrl}/soyoung/seed-keywords`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slugs: ['thermage-flx'], customWords: ['医美抗衰避坑'], autoSearch: false }),
  });
  assert.equal(seedRes.status, 200);
  const seedBody = await seedRes.json();
  assert.ok(seedBody.insertedCount >= 5);
  assert.ok(env.db.listEnabledKeywords().some(k => k.word === '医美抗衰避坑'));
});

test('works sorting and single-channel DDR download', async t => {
  const sampleMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x01, 0x02, 0x03]);
  let dlPollCount = 0;

  const mockDdr = createServer((req, res) => {
    if (req.url === '/v1/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, version: 1 })); return; }
    if (req.url === '/v1/pairing-code') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: '1234' })); return; }
    if (req.url === '/v1/pair') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ token: 'tok-ddr' })); return; }
    if (req.method === 'POST' && req.url === '/v1/downloads') {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ job: { id: 'ddr-job-1', status: 'running' } }));
      return;
    }
    if (req.url === '/v1/downloads/ddr-job-1') {
      dlPollCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ job: { id: 'ddr-job-1', status: dlPollCount >= 1 ? 'complete' : 'running' } }));
      return;
    }
    if (req.url === '/v1/downloads/ddr-job-1/file?index=0') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(sampleMp4);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => mockDdr.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { mockDdr.closeAllConnections?.(); mockDdr.close(resolve); }));
  const ddrOrigin = `http://127.0.0.1:${mockDdr.address().port}`;

  const env = await setupEnv(t, { collectorBaseUrl: ddrOrigin });

  // 模拟采集入库的两条作品，供排序与下载用例使用
  env.db.upsertWork({ videoId: '7400000000000000010', title: '热玛吉真实感受分享 #抗衰', authorProfile: { id: 'sec-1', handle: 'doc_li', name: '皮肤科李医生' }, stats: { diggCount: 320, commentCount: 40, collectCount: 80, shareCount: 15 } }, { source: 'external', keyword: '热玛吉' });
  env.db.upsertWork({ videoId: '7400000000000000011', title: '馒化修复别盲目溶酶！', authorProfile: { id: 'sec-2', handle: 'aesthetic_k', name: '审美顾问小K' }, stats: { diggCount: 1580, commentCount: 120, collectCount: 420, shareCount: 95 } }, { source: 'external', keyword: '热玛吉' });

  // RedFox 计费通道已下线：路由不存在
  const rfGone = await fetch(`${env.baseUrl}/redfox/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: '热玛吉', mode: 'search', confirmMetered: true }),
  });
  assert.equal(rfGone.status, 404);

  // Works sorting by digg_desc
  const sorted = await (await fetch(`${env.baseUrl}/works?sort=digg_desc`)).json();
  assert.equal(sorted.works[0].aweme_id, '7400000000000000011');
  assert.equal(sorted.works[1].aweme_id, '7400000000000000010');

  // DDR download
  const dlStart = await fetch(`${env.baseUrl}/downloads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: '7400000000000000011' }),
  });
  assert.equal(dlStart.status, 202);
  const dlRow = (await dlStart.json()).download;
  await env.downloads.idle();
  const dlDone = env.downloads.get(dlRow.download_id);
  assert.equal(dlDone.status, 'completed');
  assert.equal(dlDone.channel, 'ddr');
  assert.equal(dlDone.mime_type, 'video/mp4');
  assert.equal(dlDone.bytes, sampleMp4.length);
  assert.deepEqual(await readFile(dlDone.file_path), sampleMp4);

  // 只剩采集助手一条通道：旧的 channel 字段不再接受
  const staleChannel = await fetch(`${env.baseUrl}/downloads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: '7400000000000000011', channel: 'auto' }),
  });
  assert.equal(staleChannel.status, 400);

  // File stream route & delete
  const streamRes = await fetch(`${env.baseUrl}/downloads/${dlRow.download_id}/file`);
  assert.equal(streamRes.status, 200);
  assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), sampleMp4);
  const delRes = await fetch(`${env.baseUrl}/downloads/${dlRow.download_id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
});

test('MedAiStudio hook-lab, topic-radar, clone-plan and medical ad compliance check', async t => {
  const env = await setupEnv(t);
  env.db.upsertWork({
    videoId: '7400000000000000099',
    title: '千万别盲目做第五代热玛吉！这3个面诊验真细节不看容易踩坑',
    publishedAt: '2026-12-01T10:00:00.000Z',
    authorProfile: { id: 'doc-1', handle: 'dr_zhang', name: '张医生说抗衰' },
    stats: { diggCount: 1200, commentCount: 180, collectCount: 460, shareCount: 95 },
  }, { source: 'external', keyword: '热玛吉避坑' });
  env.db.insertComment({ id: 'c1', text: '请问打一次多少钱，疼不疼啊？', likes: 45, publishedAt: '2026-12-02T01:00:00Z', author: { id: 'u1', name: '小美' } }, '7400000000000000099');
  env.db.insertComment({ id: 'c2', text: '恢复期几天能化妆，怎么扫码验真？', likes: 30, publishedAt: '2026-12-02T02:00:00Z', author: { id: 'u2', name: '阿静' } }, '7400000000000000099');

  const hookRes = await fetch(`${env.baseUrl}/studio/hook-lab`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: '7400000000000000099' }),
  });
  assert.equal(hookRes.status, 201);
  const hookBp = (await hookRes.json()).blueprint;
  assert.equal(hookBp.payload.hookBreakdown.hookType, '反常识辟谣避坑型');
  assert.equal(hookBp.payload.rewriteHooks.length, 5);
  assert.ok(hookBp.payload.audienceInsights.topPainBuckets.length >= 2);

  const radarRes = await fetch(`${env.baseUrl}/studio/topic-radar`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: '光电抗衰', limit: 4 }),
  });
  assert.equal(radarRes.status, 201);
  const radarBp = (await radarRes.json()).blueprint;
  assert.equal(radarBp.payload.topics.length, 4);

  const cloneRes = await fetch(`${env.baseUrl}/studio/clone-plan`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: '7400000000000000099', persona: 'consultant_ip' }),
  });
  assert.equal(cloneRes.status, 201);
  const cloneBp = (await cloneRes.json()).blueprint;
  assert.equal(cloneBp.payload.shots.length, 5);
  assert.equal(cloneBp.payload.persona.id, 'consultant_ip');

  const compRes = await fetch(`${env.baseUrl}/studio/compliance-check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '这是全网最有效第一名的项目，一次见效永久不反弹，想了解加我微信私信发报价，绝对不能打粉毒！' }),
  });
  assert.equal(compRes.status, 200);
  const comp = await compRes.json();
  assert.equal(comp.status, 'warning');
  assert.ok(comp.hits.length >= 4);
  assert.ok(!comp.rewrittenText.includes('粉毒'));
  assert.ok(!comp.rewrittenText.includes('加我微信'));
});

test('studio links a selected topic to the hook, edited storyboard and compliance text', async t => {
  const env = await setupEnv(t);
  const post = (route, body) => fetch(env.baseUrl + '/studio/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const radar = (await (await post('topic-radar', { category: '光电抗衰' })).json()).blueprint;
  const topic = radar.payload.topics[0];
  const hook = (await (await post('hook-lab', { soyoungSlug: topic.soyoungSlug, customCaption: topic.hook3s })).json()).blueprint;
  const openingText = '我想了解这个项目的预算和恢复期。';
  const response = await post('clone-plan', { sourceHookId: hook.blueprint_id, openingText, persona: 'diary_ip' });
  assert.equal(response.status, 201);
  const plan = (await response.json()).blueprint;
  assert.equal(plan.payload.sourceHookId, hook.blueprint_id);
  assert.equal(plan.soyoung_slug, topic.soyoungSlug);
  assert.equal(plan.payload.shots[0].voiceover, openingText);
  const text = plan.payload.shots.flatMap(s => [s.voiceover, s.overlayText]).join('\n');
  const checked = await (await post('compliance-check', { text })).json();
  assert.equal(checked.originalText, text);

  assert.equal((await post('clone-plan', { sourceHookId: radar.blueprint_id })).status, 404);
  env.db.deleteBlueprint(hook.blueprint_id);
  const missing = await post('clone-plan', { sourceHookId: hook.blueprint_id });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'source_hook_not_found');
  assert.equal(env.db.getBlueprint(plan.blueprint_id).payload.shots[0].voiceover, openingText);
});
