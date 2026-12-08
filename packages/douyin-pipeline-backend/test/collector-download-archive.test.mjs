import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { DownloadService } from '../src/downloadService.mjs';
import { downloadFile, materialPage } from '../src/materialLibrary.mjs';

const sourceUrl = 'https://www.douyin.com/video/7000000001234567890';
const open = (content, type) => new Response(Buffer.from(content), { headers: { 'Content-Type': type } });

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'collector-job-archive-'));
  const db = openDb(dataDir);
  const service = new DownloadService({ db, config: { dataDir }, fetchImpl() { throw new Error('归档不应重新下载平台视频'); } });
  t.after(async () => { await service.idle(); db.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { db, service, dataDir };
}

test('一个已下载的分轨任务保留两个文件，同组失败回滚，并发重试完成后可独立预览', async t => {
  const { db, service, dataDir } = await fixture(t);
  const id = randomUUID(), calls = [];
  let secondFails = true;
  const source = {
    owner: 'account-a', sourceUrl, signal: new AbortController().signal, fileNames: ['示例-画面.mp4', '示例-音频.m4a'],
    openFile: async i => {
      calls.push(i);
      if (i === 1 && secondFails) throw new Error('读取音频失败');
      return i === 0 ? open('frames', 'video/mp4') : open('sound', 'audio/mp4');
    },
  };
  const entries = service.archiveCollectorJob(id, source);
  const ids = entries.map(row => row.download_id);
  assert.equal(entries.length, 2);
  assert.deepEqual(service.archiveCollectorJob(id, source).map(row => row.download_id), ids);
  await service.idle();
  assert.deepEqual(calls, [0,1]);
  assert.deepEqual(await readdir(path.join(dataDir, 'downloads')), []);
  assert.ok(ids.every(i => service.get(i).status === 'failed' && service.get(i).file_path === null));
  secondFails = false;
  assert.deepEqual(service.archiveCollectorJob(id, source).map(row => row.download_id), ids);
  await service.waitFor(ids[0]);
  const video = service.get(ids[0]), audio = service.get(ids[1]);
  assert.equal(audio.status, 'completed');
  assert.equal(downloadFile(video, true).mime, 'video/mp4');
  assert.equal(downloadFile(audio, true).mime, 'audio/mp4');
  assert.equal(await readFile(audio.file_path, 'utf8'), 'sound');
  assert.equal(await readFile(video.file_path, 'utf8'), 'frames');
  assert.notEqual(video.file_path, audio.file_path);
  assert.deepEqual(service.archiveCollectorJob(id, source).map(row => row.download_id), ids);
  assert.deepEqual(calls, [0,1,0,1]);
  assert.deepEqual(materialPage(db.db, { kind:'audio', limit:10, offset:0 }).items.map(x => x.file_name), ['示例-音频.m4a']);
  assert.deepEqual(materialPage(db.db, { kind:'video', limit:10, offset:0 }).items.map(x => x.file_name), ['示例-画面.mp4']);
});

test('图文归档保持完整 ZIP；相同外部任务 ID 对不同账号彼此独立', async t => {
  const { db, service } = await fixture(t);
  const id = randomUUID(), zip = Buffer.from([80,75,5,6,...Array(18).fill(0)]);
  const source = { owner:'a', sourceUrl, signal:new AbortController().signal,
    fileNames:['完整图集.zip'], openFile: async () => open(zip, 'application/zip') };
  const [image] = service.archiveCollectorJob(id, source);
  const [audio] = service.archiveCollectorJob(id, { ...source, owner:'b', fileNames:['原声.m4a'], openFile:async () => open('audio-only','audio/mp4') });
  await service.idle();
  assert.notEqual(image.download_id,audio.download_id);
  assert.deepEqual(await readFile(service.get(image.download_id).file_path),zip);
  assert.throws(() => downloadFile(service.get(image.download_id), true), { code:'preview_unsupported' });
  assert.equal(materialPage(db.db,{kind:'archive',limit:5,offset:0}).total,1);
  assert.equal(downloadFile(service.get(audio.download_id),true).mime,'audio/mp4');
  await service.remove(image.download_id);
  assert.equal(db.collectorDownloadFiles('a',id).length,0);
  assert.equal(db.collectorDownloadFiles('b',id).length,1);
});
