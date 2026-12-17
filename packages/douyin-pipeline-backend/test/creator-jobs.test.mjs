import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { CreatorMedia } from '../src/creatorMedia.mjs';
import { getJob } from '../src/creatorJobs.mjs';

const available = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);
const integration = { skip: !available && '需安装 FFmpeg 和 ffprobe' };

function picture(color = 'red') {
  return execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=720x1280,format=rgba`,
    '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 }).toString('base64');
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-jobs-'));
  const db = openDb(dir);
  const media = new CreatorMedia({ db, config: { dataDir: dir } });
  t.after(async () => {
    await media.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, media, dir };
}

test('合成任务记录排队、进度、完成状态并可查询', integration, async t => {
  const { db, media } = setup(t);
  const layer = picture();
  const { id, jobId } = media.render({ id: undefined, title: '任务测试', shots: [
    { seconds: 0.5, copy: '一' }, { seconds: 0.5, copy: '二' },
  ] }, [layer, layer]);
  const queued = getJob(db.db, jobId);
  assert.equal(queued.kind, 'render');
  assert.equal(queued.status, 'queued');
  await media.idle();
  const done = getJob(db.db, jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.progress, 100);
  assert.equal(done.stage, '已完成');
  assert.equal(done.error, '');
  assert.ok(done.finishedAt);
  assert.equal(db.getDownload(id).status, 'completed');
  // 终态取消是幂等空操作
  assert.equal(media.cancel(jobId).status, 'completed');
});

test('排队中的合成任务可以被取消且不影响前一个任务', integration, async t => {
  const { db, media } = setup(t);
  const layer = picture();
  const first = media.render({ title: '第一条', shots: [{ seconds: 0.5, copy: '一' }] }, [layer]);
  const second = media.render({ title: '第二条', shots: [{ seconds: 0.5, copy: '二' }] }, [layer]);
  assert.equal(getJob(db.db, second.jobId).status, 'queued');
  const cancelled = media.cancel(second.jobId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.stage, '已取消');
  assert.equal(db.getDownload(second.id).status, 'failed');
  assert.equal(db.getDownload(second.id).error, '已取消合成。');
  await media.idle();
  assert.equal(db.getDownload(first.id).status, 'completed');
  assert.equal(getJob(db.db, first.jobId).status, 'completed');
  assert.equal(getJob(db.db, second.jobId).status, 'cancelled');
  assert.equal(db.getDownload(second.id).status, 'failed');
});

test('取消不存在的任务返回 404 错误', integration, async t => {
  const { media } = setup(t);
  assert.throws(() => media.cancel('00000000-0000-4000-8000-000000000000'), { status: 404, code: 'creator_job_not_found' });
});
