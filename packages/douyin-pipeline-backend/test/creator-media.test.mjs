import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { CreatorMedia } from '../src/creatorMedia.mjs';
import { CreatorWorkspace } from '../src/creatorWorkspace.mjs';
import { materialPage } from '../src/materialLibrary.mjs';
import { BreakdownJobs } from '../src/breakdownJobs.mjs';
import { DownloadService } from '../src/downloadService.mjs';

const available = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);
const integration = { skip: !available && '需安装 FFmpeg 和 ffprobe' };
const versionOf = (db, id) => materialPage(db.db, { q: id, limit: 1, offset: 0 }).items[0].metadataVersion;
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 16 * 1024 * 1024 });
function picture(color, codec = 'png', size = '720x1280') {
  return ffmpeg('-f', 'lavfi', '-i', `color=${color}:s=${size},format=rgba`, '-frames:v', '1',
    '-c:v', codec, '-f', 'image2pipe', 'pipe:1').toString('base64');
}
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-media-'));
  const db = openDb(dir);
  const media = new CreatorMedia({ db, config: { dataDir: dir } });
  t.after(async () => {
    await media.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const info = id => db.db.prepare('SELECT tags, rights FROM creator_media WHERE download_id=?').get(id);
  return { dir, db, media, info };
}

test('creator media rejects unsafe imports, malformed layers and oversized timelines before queuing', async t => {
  const { db, media } = setup(t);
  const base64 = Buffer.from('not an image').toString('base64');
  for (const name of ['../共享.png', 'C:\\tmp\\pic.png', 'https://example.test/pic.png', 'a.html', 'a.m3u8']) {
    await assert.rejects(media.importFile({ name, base64 }), { code: 'invalid_creator_media' });
  }
  await assert.rejects(media.importFile({ name: 'a.png', base64: 'xx!!' }), { status: 400 });
  await assert.rejects(media.importFile({ name: 'a.png', base64, tags: [''] }), { status: 400 });
  await assert.rejects(media.importFile({ name: 'a.png', base64, rights: 'unknown' }), { status: 400 });
  await assert.rejects(media.importFile({ name: 'a.png', base64 }), { status: 422 });
  for (const [shots, layers] of [[[ { seconds: 1 } ], []], [[{ seconds: 1 }], [base64]], [[{ seconds: 16 }], [base64]]]) {
    assert.throws(() => media.render({ shots }, layers), { status: 400 });
  }
  assert.deepEqual(db.listDownloads(), []);
});

test('creator uploads are independent copies, deduplicated without escalating permissions', integration, async t => {
  const { db, media, info, dir } = setup(t);
  const base64 = picture('blue');
  const { id } = await media.importFile({ name: '品牌图.png', base64, tags: ['产品', ' 产品 ', '场景'] });
  assert.equal(info(id).rights, 'reference');
  assert.deepEqual(JSON.parse(info(id).tags), ['产品', '场景']);
  assert.deepEqual(await media.importFile({ name: '新名字.PNG', base64, rights: 'owned' }), { id });
  assert.equal(info(id).rights, 'reference');
  const row = db.getDownload(id);
  assert.equal(row.file_name, '品牌图.png');
  assert.equal(row.file_path, path.join(dir, 'downloads', id + '.png'));
  assert.equal(row.work_id, null);
  assert.equal(readFileSync(row.file_path, 'base64'), base64);
  assert.throws(() => media.assertUsable(id, 'visual'), { code: 'creator_rights_required' });
  assert.throws(() => media.render({ shots: [{ seconds: 1, materialId: id }] }, [base64]), { code: 'creator_rights_required' });
  assert.deepEqual(media.annotate(id, { metadataVersion: versionOf(db, id), rights: 'licensed', tags: [' 证据 '] }), { rights: 'licensed', tags: ['证据'] });
  assert.equal(media.assertUsable(id, 'visual').download_id, id);
  assert.throws(() => media.assertUsable(id, 'audio'), { status: 415 });
  assert.throws(() => media.render({ shots: [{ seconds: 1 }] }, [picture('red', 'png', '128x256')]), { status: 400 });
  const broken = Buffer.from(base64, 'base64').subarray(0, 36);
  await assert.rejects(media.importFile({ name: 'bad.png', base64: broken.toString('base64') }), { status: 422 });
  assert.deepEqual(readdirSync(path.join(dir, 'downloads')), [id + '.png']);
  const outside = path.join(dir, 'unrelated.png');
  writeFileSync(outside, Buffer.from(base64, 'base64'));
  db.updateDownload(id, { file_path: outside });
  assert.equal(info(id).rights, 'reference');
  media.annotate(id, { metadataVersion: versionOf(db, id), rights: 'licensed', tags: ['证据'] });
  assert.throws(() => media.assertUsable(id, 'visual'), { code: 'creator_media_unavailable' });
  db.deleteDownloadRow(id);
  assert.equal(info(id), undefined);
});

test('creator renders original card, JPEG and moving MP4 with independent MP3, then releases inputs', integration, async t => {
  const { dir, db, media, info } = setup(t);
  const red = picture('red');
  const transparent = picture('black@0');
  const image = picture('blue', 'mjpeg', '640x480');
  const upload = (name, base64) => media.importFile({ name, base64, rights: 'owned', tags: [] });
  const { id: photoId } = await upload('门店.jpg', image);
  const video = path.join(dir, 'footage.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24', '-t', '1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video);
  const { id: movieId } = await upload('展示.mp4', readFileSync(video, 'base64'));
  const tone = ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=740:duration=1', '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1');
  const { id: audioId } = await upload('配乐.mp3', tone.toString('base64'));
  const shots = [{ seconds: 0.6 }, { seconds: 0.7, materialId: photoId }, { seconds: 1.8, materialId: movieId }];
  const { id } = media.render({ title: '试片', shots, audioId }, [red, transparent, transparent]);
  assert.equal(db.getDownload(id).status, 'queued');
  for (const ref of [photoId, movieId, audioId, id]) assert.equal(media.isBusy(ref), true);
  assert.throws(() => media.annotate(photoId, { metadataVersion: versionOf(db, photoId), rights: 'reference', tags: [] }), { code: 'creator_media_busy' });
  shots[0].seconds = 10;
  await media.idle();
  const row = db.getDownload(id);
  assert.equal(row.status, 'completed', row.error);
  assert.equal(info(id).rights, 'owned');
  assert.equal(row.channel, 'creator_render');
  assert.equal(row.file_name, '试片.mp4');
  assert.equal(row.sha256.length, 64);
  for (const ref of [photoId, movieId, audioId, id]) assert.equal(media.isBusy(ref), false);
  const file = row.file_path;
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]));
  const v = streams.find(s => s.codec_type === 'video');
  const a = streams.find(s => s.codec_type === 'audio');
  assert.deepEqual([v.codec_name, v.width, v.height, v.r_frame_rate, Number(v.nb_frames), Number(v.duration)],
    ['h264', 720, 1280, '30/1', 93, 3.1]);
  assert.equal(a.codec_name, 'aac');
  assert.ok(Math.abs(Number(a.duration) - 3.1) < 0.05);
  const frame = at => ffmpeg('-ss', at, '-i', file, '-frames:v', '1', '-vf', 'scale=16:16', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  const first = frame('0.2'), second = frame('0.9');
  assert.ok(first[0] > 200 && first[2] < 20 && second[2] > 200 && second[0] < 20);
  assert.notDeepEqual(frame('1.4'), frame('2.3'));
  const music = ffmpeg('-i', file, '-map', '0:a', '-ac', '1', '-f', 's16le', 'pipe:1');
  assert.ok(music.subarray(0, 48_000).some(Boolean));
  assert.ok(!music.subarray(-48_000).some(Boolean));
  assert.ok(!readdirSync(path.join(dir, 'downloads')).some(name => name.startsWith('.creator-')));
});

test('creator handles silent film, rejected decode and interrupted queue without leaving stale active rows', integration, async t => {
  const { db, media, dir } = setup(t);
  const layer = picture('white');
  const project = { title: '静音片', shots: [{ seconds: 0.5 }] };
  const film = media.render(project, [layer]);
  await media.idle();
  assert.equal(db.getDownload(film.id).status, 'completed', db.getDownload(film.id).error);
  const bad = media.render(project, [Buffer.from(layer, 'base64').subarray(0, 36).toString('base64')]);
  await media.idle();
  assert.equal(db.getDownload(bad.id).status, 'failed');
  assert.equal(db.getDownload(bad.id).file_path, null);
  assert.ok(!db.getDownload(bad.id).error.includes(dir));
  const pending = [media.render(project, [layer]), media.render(project, [layer])];
  await media.stop();
  for (const { id } of pending) {
    assert.equal(db.getDownload(id).status, 'failed');
    assert.equal(media.isBusy(id), false);
  }
  assert.throws(() => media.render(project, [layer]), { status: 503 });
  assert.deepEqual(readdirSync(path.join(dir, 'downloads')), [film.id + '.mp4']);
});

test('local film to measured cuts to a new brand project keeps timing and replaces all images', integration, async t => {
  const { dir, db, media } = setup(t);
  const config = { dataDir: dir };
  const downloads = new DownloadService({ db, config });
  const breakdowns = new BreakdownJobs({ db, config, downloads });
  const workspace = new CreatorWorkspace({ db, media, breakdowns });
  const layers = ['black', 'white', 'blue'].map(color => picture(color));
  const seconds = [1, 1.5, 2];
  const original = media.render({ title: '节奏参考', shots: seconds.map(seconds => ({ seconds })) }, layers);
  await media.idle();
  const job = await breakdowns.submit({ downloadId: original.id, useVision: false });
  await breakdowns.queue;
  const result = breakdowns.get(job.id);
  assert.equal(result.status, 'completed', result.error);
  workspace.saveBrand({ revision: 0, name: '临时验收品牌', product: '咖啡', audience: '通勤者' });
  const draft = workspace.create({ title: '通勤咖啡怎么选', source: { kind: 'manual', label: '选购指南' }, breakdownId: job.id });
  assert.deepEqual(draft.shots.map(shot => shot.seconds), seconds);
  assert.ok(draft.shots.every(shot => shot.materialId === null));
  workspace.render(draft.id, { revision: draft.revision, layers: [layers[1], layers[2], layers[0]] });
  await media.idle();
  const { output } = workspace.get(draft.id);
  assert.equal(output.status, 'completed', output.error);
  assert.equal(output.available, true);
  assert.notEqual(db.getDownload(output.id).sha256, db.getDownload(original.id).sha256);
  await breakdowns.stop();
});
