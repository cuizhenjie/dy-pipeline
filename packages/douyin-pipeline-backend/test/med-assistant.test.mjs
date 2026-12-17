import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { statSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('benchmark comparison ranks 2-5 works, enforces protagonist swap & compliance, derives dual-column storyboard, and exports offline HTML', async t => {
  const env = await setupEnv(t);
  const works = [
    {
      videoId: '7400000000000000101',
      title: '千万别盲目做热玛吉！这3个验真细节与价格误区看懂不踩坑',
      publishedAt: '2026-12-03T10:00:00.000Z',
      authorProfile: { id: 'doc-a', handle: 'dr_chen', name: '陈医生抗衰科普' },
      stats: { diggCount: 2400, commentCount: 310, collectCount: 980, shareCount: 210 },
    },
    {
      videoId: '7400000000000000102',
      title: '热玛吉最有效第一名一次见效永久不反弹，加我微信打粉毒！',
      publishedAt: '2026-12-03T12:00:00.000Z',
      authorProfile: { id: 'ad-b', handle: 'ad_bad', name: '违禁宣传号' },
      stats: { diggCount: 5000, commentCount: 20, collectCount: 15, shareCount: 10 },
    },
    {
      videoId: '7400000000000000103',
      title: '面诊超声炮后第3天真实消肿记录，痛感与恢复期分享',
      publishedAt: '2026-12-04T09:00:00.000Z',
      authorProfile: { id: 'diary-c', handle: 'diary_lin', name: '林林护肤日志' },
      stats: { diggCount: 380, commentCount: 42, collectCount: 95, shareCount: 18 },
    },
  ];
  for (const w of works) env.db.upsertWork(w, { source: 'external', keyword: '热玛吉' });
  env.db.insertComment({ id: 'bc-1', text: '请问打一次多少钱，怎么扫码验真？', likes: 22, publishedAt: '2026-12-04T01:00:00Z', author: { id: 'u10', name: '阿琪' } }, '7400000000000000101');

  // Seed a completed video_breakdown with a real tiny JPEG frame so offline HTML embeds base64 frame proof
  const bdId = '11111111-1111-4111-8111-111111111111';
  const bdDir = path.join(env.dir, 'breakdowns', bdId);
  await mkdir(bdDir, { recursive: true });
  await writeFile(path.join(bdDir, 'frame-001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]));
  env.db.db.prepare(`INSERT INTO video_breakdowns (id, work_id, source_url, title, status, created_at, frame_count, report)
    VALUES (?, ?, ?, ?, 'completed', ?, 2, ?)`).run(
    bdId,
    '7400000000000000101',
    'https://www.douyin.com/video/7400000000000000101',
    '热玛吉样本拆解',
    '2026-12-05T00:00:00.000Z',
    JSON.stringify({
      engine: 'watch-lite',
      duration: 24,
      shots: [
        { id: 1, start: 0, end: 2.5, frame: 'frame-001.jpg', visual: '红主色正脸特写', editing: '片头开场' },
        { id: 2, start: 2.5, end: 12, frame: 'frame-002.jpg', visual: '仪器展示', editing: '硬切' },
      ],
    }),
  );

  // Too few works -> 400
  const oneRes = await fetch(`${env.baseUrl}/studio/benchmark-compare`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workIds: ['7400000000000000101'] }),
  });
  assert.equal(oneRes.status, 400);

  // Valid 3-work comparison
  const cmpRes = await fetch(`${env.baseUrl}/studio/benchmark-compare`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workIds: works.map(w => w.videoId) }),
  });
  assert.equal(cmpRes.status, 201);
  const cmpBp = (await cmpRes.json()).blueprint;
  assert.equal(cmpBp.kind, 'benchmark_compare');
  assert.equal(cmpBp.payload.recommendedWorkId, '7400000000000000101');
  const badItem = cmpBp.payload.items.find(i => i.aweme_id === '7400000000000000102');
  const goodItem = cmpBp.payload.items.find(i => i.aweme_id === '7400000000000000101');
  assert.equal(badItem.verdict, '不建议');
  assert.equal(badItem.protagonistSwap.passed, false);
  assert.equal(goodItem.verdict, '值得对标');
  assert.equal(goodItem.rhythm.hasVideoBreakdown, true);
  assert.equal(cmpBp.payload.cloneDirections.length, 3);
  for (const dir of cmpBp.payload.cloneDirections) {
    assert.ok(dir.techniques.length >= 3);
    assert.ok(!/粉毒|加我微信|最有效/.test(dir.openingHook));
  }

  // Derive dual-column clone_plan from direction #1
  const derivedRes = await fetch(`${env.baseUrl}/studio/clone-plan`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceBenchmarkId: cmpBp.blueprint_id, directionIndex: 1 }),
  });
  assert.equal(derivedRes.status, 201);
  const derivedBp = (await derivedRes.json()).blueprint;
  assert.equal(derivedBp.payload.sourceBenchmarkId, cmpBp.blueprint_id);
  assert.equal(derivedBp.payload.persona.id, 'consultant_ip');
  assert.equal(derivedBp.payload.shots[0].originalRef.breakdownId, bdId);
  assert.equal(derivedBp.payload.shots[0].originalRef.frame, 'frame-001.jpg');

  // Export single-file offline HTML with embedded base64 keyframe & strict CSP
  const htmlRes = await fetch(`${env.baseUrl}/studio/blueprints/${derivedBp.blueprint_id}/export.html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type'), /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /data:image\/jpeg;base64,/);
  assert.match(html, /双栏可视化分镜表/);
});

test('older blueprint rows gain draft publication status without being rewritten', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'med-credential-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = new DatabaseSync(path.join(dir, 'pipeline.db'));
  raw.exec(`CREATE TABLE ai_blueprints (
    blueprint_id TEXT PRIMARY KEY, kind TEXT NOT NULL, work_id TEXT, soyoung_slug TEXT,
    title TEXT NOT NULL, payload TEXT NOT NULL, compliance_status TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO ai_blueprints VALUES ('11111111-1111-4111-8111-111111111111','clone_plan',NULL,NULL,'旧草稿','{}','clean','2026-01-01T00:00:00.000Z');
    CREATE TABLE med_compliance_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      institution_license TEXT NOT NULL DEFAULT '',
      physician_qualification TEXT NOT NULL DEFAULT '',
      ad_review_certificate TEXT NOT NULL DEFAULT '',
      updated_at TEXT);
    INSERT INTO med_compliance_profile VALUES (1,'旧-医许-明文','','','2026-01-01T00:00:00.000Z');`);
  raw.close();
  const db = openDb(dir);
  t.after(() => db.close());
  const row = db.getBlueprint('11111111-1111-4111-8111-111111111111');
  assert.equal(row.title, '旧草稿');
  assert.equal(row.publication_status, 'draft');
  assert.equal(db.getMedCredentials().institutionLicense, '旧-医许-明文');
  const migratedCredential = db.prepare('SELECT institution_license FROM med_compliance_profile WHERE id=1').get();
  assert.match(migratedCredential.institution_license, /^enc:v1:/);
  assert.ok(!migratedCredential.institution_license.includes('旧-医许-明文'));
  assert.deepEqual(db.getMedCredentials(), {
    institutionLicense: '旧-医许-明文',
    physicianQualification: '',
    adReviewCertificate: '',
    attestedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
});

test('missing institution, physician or ad-review credentials block publish export but still save drafts', async t => {
  const env = await setupEnv(t);
  const post = (pathname, body) => fetch(`${env.baseUrl}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const empty = await (await fetch(`${env.baseUrl}/studio/credentials`)).json();
  assert.equal(empty.gate.ready, false);
  assert.equal(empty.gate.source, 'operator_attested');
  assert.deepEqual(empty.gate.missing, ['机构许可', '医师资格', '医疗广告审查证明']);
  assert.match(empty.gate.message, /只能保存草稿/);
  assert.match(empty.gate.message, /不对接政府部门核验接口/);

  env.db.upsertWork({
    videoId: '7400000000000000088',
    title: '热玛吉面诊前先核对资质，别只看价格',
    publishedAt: '2026-12-01T10:00:00.000Z',
    authorProfile: { id: 'doc-2', handle: 'dr_li', name: '李医生' },
    stats: { diggCount: 80, commentCount: 4, collectCount: 10, shareCount: 2 },
  }, { source: 'external', keyword: '热玛吉' });

  const cloneRes = await post('/studio/clone-plan', { workId: '7400000000000000088', persona: 'doctor_ip' });
  assert.equal(cloneRes.status, 201);
  const cloneBp = (await cloneRes.json()).blueprint;
  assert.equal(cloneBp.publication_status, 'draft');
  assert.equal(cloneBp.payload.publishGate.mode, 'draft_until_credentials');
  assert.ok(Array.isArray(cloneBp.payload.shots) && cloneBp.payload.shots.length >= 3);
  assert.ok(String(cloneBp.payload.agentDeepPrompt || '').length > 0);

  const blocked = await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {});
  assert.equal(blocked.status, 403);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.error, 'credentials_incomplete');
  assert.equal(blockedBody.copy, undefined);
  for (const label of ['机构许可', '医师资格', '医疗广告审查证明']) assert.match(blockedBody.message, new RegExp(label));
  assert.match(blockedBody.message, /只能保存草稿/);
  assert.equal((await (await fetch(`${env.baseUrl}/studio/blueprints/${cloneBp.blueprint_id}`)).json()).blueprint.publication_status, 'draft');

  const partial = await post('/studio/credentials', { institutionLicense: '  医许-测试-1001  ', physicianQualification: '医师资格-测试-2002' });
  assert.equal(partial.status, 200);
  const partialBody = await partial.json();
  assert.equal(partialBody.institutionLicense, '医许-测试-1001');
  assert.equal(partialBody.gate.ready, false);
  assert.deepEqual(partialBody.gate.missing, ['医疗广告审查证明']);
  assert.equal((await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {})).status, 403);

  assert.equal((await post('/studio/credentials', { extra: 'nope' })).status, 400);
  assert.equal((await post('/studio/credentials', { adReviewCertificate: '医'.repeat(201) })).status, 400);
  assert.equal((await post('/studio/credentials', { adReviewCertificate: 3003 })).status, 400);

  const saved = await post('/studio/credentials', {
    institutionLicense: '医许-测试-1001',
    physicianQualification: '医师资格-测试-2002',
    adReviewCertificate: '医广审-测试-3003',
  });
  assert.equal(saved.status, 400);
  assert.equal((await saved.json()).error, 'attestation_required');

  const attested = await post('/studio/credentials', {
    institutionLicense: '医许-测试-1001',
    physicianQualification: '医师资格-测试-2002',
    adReviewCertificate: '医广审-测试-3003',
    attested: true,
  });
  assert.equal(attested.status, 200);
  const profile = await attested.json();
  assert.equal(profile.gate.ready, true);
  assert.equal(profile.gate.attested, true);
  assert.match(profile.gate.message, /不核验真伪/);
  assert.deepEqual(env.db.getMedCredentials(), {
    institutionLicense: '医许-测试-1001',
    physicianQualification: '医师资格-测试-2002',
    adReviewCertificate: '医广审-测试-3003',
    attestedAt: profile.attestedAt,
    updatedAt: profile.updatedAt,
  });
  const rawCredential = env.db.prepare('SELECT institution_license, physician_qualification, ad_review_certificate FROM med_compliance_profile WHERE id=1').get();
  assert.match(rawCredential.institution_license, /^enc:v1:/);
  assert.ok(!JSON.stringify(rawCredential).includes('医许-测试-1001'));
  assert.equal(statSync(path.join(env.dir, 'med-credentials.key')).mode & 0o777, 0o600);

  const stillDraft = await post('/studio/topic-radar', { category: 'all', limit: 3 });
  assert.equal(stillDraft.status, 201);
  const radarBp = (await stillDraft.json()).blueprint;
  assert.equal(radarBp.publication_status, 'draft');
  assert.equal(radarBp.payload.publishGate.mode, 'draft_until_credentials');

  const exported = await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {});
  assert.equal(exported.status, 200);
  const exportedBody = await exported.json();
  assert.equal(exportedBody.blueprint.publication_status, 'publish_ready');
  assert.equal(exportedBody.copy.format, 'storyboard_text');
  assert.match(exportedBody.copy.text, /口播：/);
  assert.match(exportedBody.copy.assetPolicy, /自有/);
  assert.doesNotMatch(exportedBody.copy.text, /https?:\/\//);
  const copyJson = JSON.stringify(exportedBody.copy);
  assert.equal(copyJson.includes('医许-测试-1001'), false);
  assert.equal(copyJson.includes('医师资格-测试-2002'), false);
  assert.equal(copyJson.includes('医广审-测试-3003'), false);

  const radarExport = await post(`/studio/blueprints/${radarBp.blueprint_id}/export`, {});
  assert.equal(radarExport.status, 200);
  const radarCopy = (await radarExport.json()).copy;
  assert.equal(radarCopy.kind, 'topic_radar');
  assert.match(radarCopy.text, /开头：/);
  assert.match(radarCopy.text, /CTA：/);
  assert.doesNotMatch(radarCopy.text, /https?:\/\//);

  const hookRes = await post('/studio/hook-lab', { workId: '7400000000000000088' });
  assert.equal(hookRes.status, 201);
  const hookBp = (await hookRes.json()).blueprint;
  assert.equal(hookBp.publication_status, 'draft');
  const hookExport = await post(`/studio/blueprints/${hookBp.blueprint_id}/export`, {});
  assert.equal(hookExport.status, 200);
  const hookCopy = (await hookExport.json()).copy;
  assert.equal(hookCopy.kind, 'hook_lab');
  assert.match(hookCopy.text, /钩子：/);
  assert.doesNotMatch(JSON.stringify(hookCopy), /https?:\/\//);

  // 门禁失效路径：清空任一证照后确认失效，导出重新回到 403 且可发布状态被降级回草稿。
  const cleared = await post('/studio/credentials', { adReviewCertificate: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.status >= 200, true);
  const clearedProfile = await cleared.json();
  assert.equal(clearedProfile.gate.ready, false);
  const reblocked = await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {});
  assert.equal(reblocked.status, 403);
  assert.equal((await (await fetch(`${env.baseUrl}/studio/blueprints/${cloneBp.blueprint_id}`)).json()).blueprint.publication_status, 'draft');
});
