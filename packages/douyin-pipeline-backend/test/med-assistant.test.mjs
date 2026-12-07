import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient } from '../src/collector.mjs';
import { SoyoungService, SOYOUNG_CATEGORIES } from '../src/soyoungService.mjs';
import { RedfoxClient } from '../src/redfoxClient.mjs';
import { DownloadService } from '../src/downloadService.mjs';
import { MedAiStudio } from '../src/medAiStudio.mjs';
import { startServer } from '../src/server.mjs';

async function setupEnv(t, { redfoxBaseUrl = 'https://redfox.hk', collectorBaseUrl = 'http://127.0.0.1:4799', redfoxKey = '' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'med-assistant-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    collector: { baseUrl: collectorBaseUrl, requestDelayMs: 0, searchMaxPages: 2, commentsMaxPages: 2, repliesMaxPagesPerComment: 1, maxCommentsWithReplies: 5, maxWorksPerKeyword: 10 },
    filters: { publishedWithinDays: 15, minDiggCount: 50 },
    bitable: { enabled: false },
    schedule: { enabled: false, timeZone: 'Asia/Shanghai' },
    redfox: { enabled: Boolean(redfoxKey), apiKey: redfoxKey, baseUrl: redfoxBaseUrl, fallbackOnCollectorOffline: Boolean(redfoxKey) },
    server: { port: 0 },
    dataDir: dir,
  };
  const db = openDb(dir);
  t.after(() => db.close());
  const collector = new CollectorClient(config.collector);
  const redfox = new RedfoxClient({ config, db });
  const runner = new Runner({ db, collector, config, redfox });
  const soyoung = new SoyoungService({ db, runner, allowLoopbackForTest: true });
  soyoung.seedDefaults();
  const downloads = new DownloadService({ db, config, collector, redfox, allowLoopbackMediaForTest: true });
  const studio = new MedAiStudio({ db, soyoungService: soyoung });
  const server = startServer({ config, db, runner, soyoungService: soyoung, redfoxClient: redfox, downloadService: downloads, medAiStudio: studio });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { dir, config, db, runner, soyoung, redfox, downloads, studio, baseUrl };
}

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

test('works sorting, DDR and RedFox dual-mode download, and RedFox search fallback', async t => {
  const sampleMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x01, 0x02, 0x03]);
  let dlPollCount = 0;

  const mockDdr = createServer((req, res) => {
    if (req.url === '/v1/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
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

  let redfoxOrigin;
  const mockRedfox = createServer((req, res) => {
    if (req.url === '/media/clip.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(sampleMp4);
      return;
    }
    if (req.url === '/story/api/dyData/searchArticle') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 2000,
        data: {
          hasMore: false,
          list: [
            { workId: '7400000000000000010', title: '热玛吉真实感受分享 #抗衰', likeCount: 320, commentCount: 40, collectCount: 80, shareCount: 15, accountName: '皮肤科李医生', authorId: 'sec-1' },
            { workId: '7400000000000000011', title: '馒化修复别盲目溶酶！', likeCount: 1580, commentCount: 120, collectCount: 420, shareCount: 95, accountName: '审美顾问小K', authorId: 'sec-2' },
          ],
        },
      }));
      return;
    }
    if (req.url === '/story/api/parseWork/videoDownload/douyin') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 2000, data: { videoUrl: `${redfoxOrigin}/media/clip.mp4`, title: 'test' } }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => mockRedfox.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { mockRedfox.closeAllConnections?.(); mockRedfox.close(resolve); }));
  redfoxOrigin = `http://127.0.0.1:${mockRedfox.address().port}`;

  const env = await setupEnv(t, { collectorBaseUrl: ddrOrigin, redfoxBaseUrl: redfoxOrigin, redfoxKey: 'rf_test_key' });

  // RedFox metered confirmation check + search
  const rejectUnconfirmed = await fetch(`${env.baseUrl}/redfox/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: '热玛吉', mode: 'search' }),
  });
  assert.equal(rejectUnconfirmed.status, 400);

  const rfSearch = await fetch(`${env.baseUrl}/redfox/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: '热玛吉', mode: 'search', confirmMetered: true }),
  });
  assert.equal(rfSearch.status, 200);
  const rfData = await rfSearch.json();
  assert.equal(rfData.kept, 2);

  // Works sorting by digg_desc
  const sorted = await (await fetch(`${env.baseUrl}/works?sort=digg_desc`)).json();
  assert.equal(sorted.works[0].aweme_id, '7400000000000000011');
  assert.equal(sorted.works[1].aweme_id, '7400000000000000010');

  // DDR download
  const dlStart = await fetch(`${env.baseUrl}/downloads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: '7400000000000000011', channel: 'ddr' }),
  });
  assert.equal(dlStart.status, 202);
  const dlRow = (await dlStart.json()).download;
  await env.downloads.idle();
  const dlDone = env.downloads.get(dlRow.download_id);
  assert.equal(dlDone.status, 'completed');
  assert.equal(dlDone.bytes, sampleMp4.length);
  assert.deepEqual(await readFile(dlDone.file_path), sampleMp4);

  // RedFox download
  const rfDl = await env.downloads.enqueue({ workId: '7400000000000000010', channel: 'redfox' });
  await env.downloads.idle();
  const rfDlDone = env.downloads.get(rfDl.download_id);
  assert.equal(rfDlDone.status, 'completed');
  assert.equal(rfDlDone.channel, 'redfox');

  // File stream route & delete
  const streamRes = await fetch(`${env.baseUrl}/downloads/${rfDl.download_id}/file`);
  assert.equal(streamRes.status, 200);
  assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), sampleMp4);
  const delRes = await fetch(`${env.baseUrl}/downloads/${rfDl.download_id}`, { method: 'DELETE' });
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

test('older blueprint rows gain draft publication status without being rewritten', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'med-credential-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = new DatabaseSync(path.join(dir, 'pipeline.db'));
  raw.exec(`CREATE TABLE ai_blueprints (
    blueprint_id TEXT PRIMARY KEY, kind TEXT NOT NULL, work_id TEXT, soyoung_slug TEXT,
    title TEXT NOT NULL, payload TEXT NOT NULL, compliance_status TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO ai_blueprints VALUES ('11111111-1111-4111-8111-111111111111','clone_plan',NULL,NULL,'旧草稿','{}','clean','2026-01-01T00:00:00.000Z');`);
  raw.close();
  const db = openDb(dir);
  t.after(() => db.close());
  const row = db.getBlueprint('11111111-1111-4111-8111-111111111111');
  assert.equal(row.title, '旧草稿');
  assert.equal(row.publication_status, 'draft');
  assert.deepEqual(db.getMedCredentials(), {
    institutionLicense: '',
    physicianQualification: '',
    adReviewCertificate: '',
    updatedAt: null,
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
  assert.ok(cloneBp.payload.worthBenchmarking.replaceContent.some(line => line.includes('不复制对标原片文件')));
  const workUrl = cloneBp.payload.benchmarkWork.url;
  assert.match(workUrl, /^https:\/\/www\.douyin\.com\/video\/7400000000000000088$/);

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
  assert.equal(saved.status, 200);
  const profile = await saved.json();
  assert.equal(profile.gate.ready, true);
  assert.match(profile.gate.message, /不核验真伪/);
  assert.deepEqual(env.db.getMedCredentials(), {
    institutionLicense: '医许-测试-1001',
    physicianQualification: '医师资格-测试-2002',
    adReviewCertificate: '医广审-测试-3003',
    updatedAt: profile.updatedAt,
  });

  const stillDraft = await post('/studio/topic-radar', { category: '光电抗衰', limit: 3 });
  assert.equal(stillDraft.status, 201);
  const radarBp = (await stillDraft.json()).blueprint;
  assert.equal(radarBp.publication_status, 'draft');

  const exported = await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {});
  assert.equal(exported.status, 200);
  const exportedBody = await exported.json();
  assert.equal(exportedBody.blueprint.publication_status, 'publish_ready');
  assert.equal(exportedBody.copy.format, 'storyboard_text');
  assert.match(exportedBody.copy.text, /口播：/);
  assert.match(exportedBody.copy.assetPolicy, /自有/);
  assert.doesNotMatch(exportedBody.copy.text, /https?:\/\//);
  const copyJson = JSON.stringify(exportedBody.copy);
  assert.equal(copyJson.includes(workUrl), false);
  assert.equal(copyJson.includes('医许-测试-1001'), false);
  assert.equal(copyJson.includes('医师资格-测试-2002'), false);
  assert.equal(copyJson.includes('医广审-测试-3003'), false);

  const radarExport = await post(`/studio/blueprints/${radarBp.blueprint_id}/export`, {});
  assert.equal(radarExport.status, 200);
  const radarCopy = (await radarExport.json()).copy;
  assert.equal(radarCopy.kind, 'topic_radar');
  assert.match(radarCopy.text, /开头：/);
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
  assert.equal(JSON.stringify(hookCopy).includes(workUrl), false);

  const cleared = await post('/studio/credentials', { physicianQualification: '   ' });
  assert.equal(cleared.status, 200);
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.physicianQualification, '');
  assert.deepEqual(clearedBody.gate.missing, ['医师资格']);
  assert.equal((await (await fetch(`${env.baseUrl}/studio/blueprints/${cloneBp.blueprint_id}`)).json()).blueprint.publication_status, 'draft');
  assert.equal((await (await fetch(`${env.baseUrl}/studio/blueprints/${radarBp.blueprint_id}`)).json()).blueprint.publication_status, 'draft');
  assert.equal((await (await fetch(`${env.baseUrl}/studio/blueprints/${hookBp.blueprint_id}`)).json()).blueprint.publication_status, 'draft');
  const blockedAgain = await post(`/studio/blueprints/${cloneBp.blueprint_id}/export`, {});
  assert.equal(blockedAgain.status, 403);
  assert.match((await blockedAgain.json()).message, /尚未填写「医师资格」/);
  assert.equal((await post('/studio/blueprints/11111111-1111-4111-8111-111111111111/export', {})).status, 404);
});
