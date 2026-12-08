import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient } from '../src/collector.mjs';
import { SoyoungService } from '../src/soyoungService.mjs';
import { RedfoxClient } from '../src/redfoxClient.mjs';
import { DownloadService } from '../src/downloadService.mjs';
import { MedAiStudio } from '../src/medAiStudio.mjs';
import { startServer } from '../src/server.mjs';

async function setupEnv(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'asset-library-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    collector: { baseUrl: 'http://127.0.0.1:4799', requestDelayMs: 0, searchMaxPages: 1, commentsMaxPages: 1, repliesMaxPagesPerComment: 1, maxCommentsWithReplies: 1, maxWorksPerKeyword: 5 },
    filters: { publishedWithinDays: 15, minDiggCount: 50 },
    bitable: { enabled: false },
    schedule: { enabled: false, timeZone: 'Asia/Shanghai' },
    redfox: { enabled: false, apiKey: '', baseUrl: 'https://redfox.example', fallbackOnCollectorOffline: false },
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
  return { dir, db, studio, baseUrl };
}

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  return { status: response.status, body };
}

const post = (url, body) => json(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('owned assets can be tagged, linked, authorized, and referenced by storyboard shots', async t => {
  const env = await setupEnv(t);
  assert.equal(env.db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='media_assets'").get().name, 'media_assets');

  const other = env.db.insertDownload({
    work_id: '7400000000000000099',
    source_url: 'https://www.douyin.com/video/7400000000000000099',
    channel: 'ddr',
    status: 'completed',
    file_path: '/tmp/other-people-finished.mp4',
    file_name: 'other-people-finished.mp4',
  });

  const rejectedSource = await post(`${env.baseUrl}/assets`, {
    title: '别人的成片',
    source: 'douyin_download',
    filePath: '/library/copied.mp4',
  });
  assert.equal(rejectedSource.status, 400);
  assert.equal(rejectedSource.body.error, 'asset_source_rejected');

  const rejectedField = await post(`${env.baseUrl}/assets`, {
    title: '从下载导入',
    source: 'own_finished',
    downloadId: other.download_id,
  });
  assert.equal(rejectedField.status, 400);
  assert.equal(rejectedField.body.error, 'invalid_request');

  const rejectedPath = await post(`${env.baseUrl}/assets`, {
    title: '下载文件改挂素材库',
    source: 'own_finished',
    authorizationStatus: 'authorized',
    filePath: other.file_path,
  });
  assert.equal(rejectedPath.status, 409);
  assert.equal(rejectedPath.body.error, 'download_not_reusable');

  // 同一路径换写法（./、..）也必须识别为下载文件，不能绕过素材来源限制。
  const sameViaDot = await post(`${env.baseUrl}/assets`, {
    title: '下载文件加点绕过',
    source: 'own_finished',
    filePath: `${path.dirname(other.file_path)}${path.sep}.${path.sep}${path.basename(other.file_path)}`,
  });
  assert.equal(sameViaDot.status, 409);
  assert.equal(sameViaDot.body.error, 'download_not_reusable');

  const sameViaParent = await post(`${env.baseUrl}/assets`, {
    title: '下载文件上跳绕过',
    source: 'own_finished',
    filePath: `${path.dirname(other.file_path)}${path.sep}sub${path.sep}..${path.sep}${path.basename(other.file_path)}`,
  });
  assert.equal(sameViaParent.status, 409);
  assert.equal(sameViaParent.body.error, 'download_not_reusable');

  // 符号链接指向下载文件同样不能登记（Windows 创建符号链接需要额外权限，跳过）。
  if (process.platform !== 'win32') {
    const linkDir = path.join(env.dir, 'downloads');
    const realFile = path.join(linkDir, 'downloaded.mp4');
    const linkFile = path.join(linkDir, 'alias.mp4');
    await mkdir(linkDir, { recursive: true });
    await writeFile(realFile, 'downloaded');
    await symlink(realFile, linkFile);
    env.db.insertDownload({
      work_id: '7400000000000000100',
      source_url: 'https://www.douyin.com/video/7400000000000000100',
      channel: 'ddr',
      status: 'completed',
      file_path: realFile,
      file_name: 'downloaded.mp4',
    });
    const viaSymlink = await post(`${env.baseUrl}/assets`, {
      title: '符号链接绕过',
      source: 'own_finished',
      filePath: linkFile,
    });
    assert.equal(viaSymlink.status, 409);
    assert.equal(viaSymlink.body.error, 'download_not_reusable');
  }

  const remote = await post(`${env.baseUrl}/assets`, {
    title: '平台链接',
    source: 'authorized_grant',
    filePath: 'https://www.douyin.com/video/7400000000000000099',
  });
  assert.equal(remote.status, 400);
  assert.equal(remote.body.error, 'remote_asset_rejected');

  const product = await post(`${env.baseUrl}/assets`, {
    title: '产品不能当项目',
    source: 'own_finished',
    soyoungSlug: 'nubai-angel',
  });
  assert.equal(product.status, 400);
  assert.equal(product.body.error, 'project_not_found');

  const created = await post(`${env.baseUrl}/assets`, {
    title: '本院热玛吉面诊成片',
    source: 'own_finished',
    soyoungSlug: 'thermage-flx',
    filePath: '/library/own-thermage.mp4',
    tags: ['口播', '面诊'],
    notes: '本账号实拍',
  });
  assert.equal(created.status, 201);
  const asset = created.body.asset;
  assert.equal(asset.source, 'own_finished');
  assert.equal(asset.authorization_status, 'pending');
  assert.equal(asset.soyoung_slug, 'thermage-flx');
  assert.equal(asset.file_name, 'own-thermage.mp4');
  assert.deepEqual(asset.tags, ['口播', '面诊']);

  const pendingClone = await post(`${env.baseUrl}/studio/clone-plan`, {
    soyoungSlug: 'thermage-flx',
    persona: 'doctor_ip',
    assetIds: [asset.asset_id],
  });
  assert.equal(pendingClone.status, 409);
  assert.equal(pendingClone.body.error, 'asset_not_authorized');

  const downloadAsAsset = await post(`${env.baseUrl}/studio/clone-plan`, {
    persona: 'doctor_ip',
    assetIds: [other.download_id],
  });
  assert.equal(downloadAsAsset.status, 404);
  assert.equal(downloadAsAsset.body.error, 'asset_not_found');
  assert.equal(env.db.listAssets().length, 1);
  assert.equal(env.db.getDownload(other.download_id).file_path, other.file_path);
  assert.equal(env.db.listDownloads().length, process.platform === 'win32' ? 1 : 2);

  const authorized = await json(`${env.baseUrl}/assets/${asset.asset_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ authorizationStatus: 'authorized', tags: ['成片'] }),
  });
  assert.equal(authorized.status, 200);
  assert.equal(authorized.body.asset.authorization_status, 'authorized');
  assert.deepEqual(authorized.body.asset.tags, ['成片']);

  const mismatch = await post(`${env.baseUrl}/assets`, {
    title: '超声炮授权空镜',
    source: 'authorized_grant',
    authorizationStatus: 'authorized',
    soyoungSlug: 'peninsula-ultrasound',
    filePath: '/library/own-ultrasound.mp4',
  });
  assert.equal(mismatch.status, 201);
  const wrongProject = await post(`${env.baseUrl}/studio/clone-plan`, {
    soyoungSlug: 'thermage-flx',
    assetIds: [mismatch.body.asset.asset_id],
  });
  assert.equal(wrongProject.status, 409);
  assert.equal(wrongProject.body.error, 'asset_project_mismatch');

  const cloned = await post(`${env.baseUrl}/studio/clone-plan`, {
    soyoungSlug: 'thermage-flx',
    persona: 'consultant_ip',
    assetIds: [asset.asset_id],
  });
  assert.equal(cloned.status, 201);
  const shots = cloned.body.blueprint.payload.shots;
  assert.equal(shots.length, 5);
  assert.deepEqual(shots.map(shot => shot.shotNo), [1, 2, 3, 4, 5]);
  assert.equal(shots[0].assetId, asset.asset_id);
  assert.equal(shots[1].assetId, null);
  assert.equal(cloned.body.blueprint.payload.referencedAssets[0].file_path, '/library/own-thermage.mp4');
  assert.equal(cloned.body.blueprint.payload.referencedAssets[0].soyoung_slug, 'thermage-flx');
  assert.equal(cloned.body.blueprint.payload.referencedAssets[0].authorization_status, 'authorized');
  const serialized = JSON.stringify(cloned.body.blueprint.payload);
  assert.equal(serialized.includes('other-people-finished.mp4'), false);
  assert.equal(serialized.includes(other.download_id), false);

  const bare = await post(`${env.baseUrl}/studio/clone-plan`, { persona: 'doctor_ip' });
  assert.equal(bare.status, 201);
  assert.ok(bare.body.blueprint.payload.shots.every(shot => shot.assetId === null && shot.shotNo >= 1));

  const listed = await json(`${env.baseUrl}/assets?authorizationStatus=authorized&source=own_finished&soyoungSlug=thermage-flx`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.assets.map(item => item.asset_id), [asset.asset_id]);

  const unlinked = await json(`${env.baseUrl}/assets/${asset.asset_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ soyoungSlug: null }),
  });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.asset.soyoung_slug, null);
  const relinked = await json(`${env.baseUrl}/assets/${asset.asset_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ soyoungSlug: 'thermage-flx' }),
  });
  assert.equal(relinked.status, 200);
  assert.equal(relinked.body.asset.soyoung_slug, 'thermage-flx');

  const revoked = await json(`${env.baseUrl}/assets/${asset.asset_id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ authorizationStatus: 'revoked' }),
  });
  assert.equal(revoked.status, 200);
  const blocked = await post(`${env.baseUrl}/studio/clone-plan`, {
    soyoungSlug: 'thermage-flx',
    assetIds: [asset.asset_id],
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'asset_not_authorized');

  const removed = await json(`${env.baseUrl}/assets/${asset.asset_id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deleted, true);
  const missing = await json(`${env.baseUrl}/assets/${asset.asset_id}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'asset_not_found');
  assert.equal(env.db.listDownloads().length, process.platform === 'win32' ? 1 : 2);
});

test('topic radar still ranks hotspots from the local database only', async t => {
  const env = await setupEnv(t);
  const low = '7400000000000000021';
  const high = '7400000000000000022';
  env.db.upsertWork({
    videoId: low,
    title: 'local-only-low',
    authorProfile: { id: 'local-a', name: '甲' },
    stats: { diggCount: 10, commentCount: 1, collectCount: 0, shareCount: 0 },
  }, { source: 'external', keyword: 'local-low' });
  env.db.upsertWork({
    videoId: high,
    title: 'local-only-high',
    authorProfile: { id: 'local-b', name: '乙' },
    stats: { diggCount: 9000, commentCount: 400, collectCount: 800, shareCount: 200 },
  }, { source: 'external', keyword: 'local-high' });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (!target.startsWith(env.baseUrl)) throw new Error(`unexpected remote source ${target}`);
    return originalFetch(url, options);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const sorted = await json(`${env.baseUrl}/works?sort=engagement_desc`);
  assert.equal(sorted.status, 200);
  assert.deepEqual(sorted.body.works.map(work => work.aweme_id), [high, low]);

  const radar = await post(`${env.baseUrl}/studio/topic-radar`, { limit: 3 });
  assert.equal(radar.status, 201);
  assert.equal(radar.body.blueprint.payload.status, 'ready');
  assert.equal(radar.body.blueprint.payload.source, 'local_works');
  assert.equal(radar.body.blueprint.payload.referencedWorks, 2);
  assert.equal(radar.body.blueprint.payload.topics[0].benchmarkWorkId, high);
  for (const topic of radar.body.blueprint.payload.topics) {
    assert.ok([high, low].includes(topic.benchmarkWorkId));
  }
  assert.equal(env.db.listAssets().length, 0);
});
