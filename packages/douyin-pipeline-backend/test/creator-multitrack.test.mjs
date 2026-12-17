import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { CreatorMedia } from '../src/creatorMedia.mjs';

const available = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);
const integration = { skip: !available && '需安装 FFmpeg 和 ffprobe' };

function ffmpegRun(args) {
  return execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 16 * 1024 * 1024 });
}

function picture(color = 'red') {
  return ffmpegRun(['-f', 'lavfi', '-i', `color=${color}:s=720x1280,format=rgba`, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']).toString('base64');
}

function tone(frequency, duration) {
  return ffmpegRun(['-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${duration}`, '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1']).toString('base64');
}

test('多轨音频（口播/配乐/音效）+ 独立字幕图层合成', integration, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-multitrack-'));
  const db = openDb(dir);
  const media = new CreatorMedia({ db, config: { dataDir: dir } });
  t.after(async () => {
    await media.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const card = picture('red');
  const transparent = picture('black@0');
  const voice = await media.importFile({ name: '口播.mp3', base64: tone(440, 2), rights: 'owned', tags: [] });
  const bgm = await media.importFile({ name: '配乐.mp3', base64: tone(660, 2), rights: 'licensed', tags: [] });
  const sfx = await media.importFile({ name: '音效.mp3', base64: tone(880, 0.5), rights: 'owned', tags: [] });
  const image = await media.importFile({ name: '背景图.png', base64: picture('blue'), rights: 'owned', tags: [] });

  assert.throws(() => media.render({
    title: '缺字幕层', subtitleStyle: 'classic', shots: [{ seconds: 1 }, { seconds: 1 }],
  }, [card, card]), { status: 400, code: 'subtitle_layers_missing' });
  assert.throws(() => media.render({
    title: '坏音量', subtitleStyle: 'none', shots: [{ seconds: 1 }], bgmVolume: 1.5, audioId: bgm.id,
  }, [card]), { status: 400, code: 'invalid_audio_volume' });
  assert.throws(() => media.render({
    title: '坏字幕样式', subtitleStyle: 'fancy', shots: [{ seconds: 1 }],
  }, [card]), { status: 400, code: 'invalid_subtitle_style' });
  assert.throws(() => media.render({
    title: '图片当音频', subtitleStyle: 'none', shots: [{ seconds: 1 }], voiceId: image.id,
  }, [card]), { code: 'creator_media_wrong_type' });

  const project = {
    id: '00000000-0000-4000-8000-000000000000',
    title: '多轨试片',
    shots: [{ seconds: 1, materialId: null }, { seconds: 1, materialId: image.id }],
    voiceId: voice.id, audioId: bgm.id, sfxId: sfx.id, bgmVolume: 0.3, subtitleStyle: 'vivid',
  };
  const { id, jobId } = media.render(project, [card, card], [transparent, transparent]);
  await media.idle();
  const row = db.getDownload(id);
  assert.equal(row.status, 'completed', row.error);
  const job = db.db.prepare('SELECT * FROM creator_jobs WHERE id=?').get(jobId);
  assert.equal(job.status, 'completed');
  assert.equal(job.project_id, project.id);
  assert.equal(job.progress, 100);
  const { streams, format } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', row.file_path]));
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  assert.deepEqual([video.codec_name, video.width, video.height, Number(video.nb_frames)], ['h264', 720, 1280, 60]);
  assert.equal(audio.codec_name, 'aac');
  assert.equal(Number(audio.channels), 2);
  assert.equal(Number(audio.sample_rate), 48000);
  assert.ok(Math.abs(Number(format.duration) - 2) < 0.08);
  const pcm = ffmpegRun(['-i', row.file_path, '-map', '0:a', '-ac', '1', '-f', 's16le', 'pipe:1']);
  assert.ok(pcm.subarray(0, 24_000).some(Boolean), '合成音轨不应静音');
  // 音效只在前 0.5 秒出现，末尾仍应有背景音乐（两条音轨都是 2 秒）
  assert.ok(pcm.subarray(pcm.length - 24_000).some(Boolean), '末尾应有配乐铺底');
  assert.equal(db.getDownload(row.channel === 'creator_render' ? id : id).bytes, row.bytes);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM creator_jobs WHERE kind=?').get('render').n, 1);
});
