import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzeVideo, analyzeVideoWatchLite, buildCloneProject, exportBreakdownMarkdown, runBreakdownTool } from '../src/videoBreakdown.mjs';

const run = promisify(execFile);

test('clone timeline retains fractional frame boundaries, media reference and editable replacement instructions', () => {
  const d = 1001 / 30000;
  const row = { visual: '近景', subtitles: '', typography: '', overlays: '', editing: '切换', sound: '人声' };
  const report = { frameRate: '30000/1001', width: 1080, height: 1920, duration: 5 * d,
    sourceTimecode: '01:00:00;00', hasAudio: true, shots: [
      { ...row, id: 1, start: 0, end: 3 * d, frame: 'frame-001.jpg' },
      { ...row, id: 2, start: 3 * d, end: 5 * d, frame: 'frame-002.jpg' },
    ] };
  const project = buildCloneProject(report, { filePath: path.resolve('茶馆 #1.mp4'), title: 'A&B', brief: '拍摄茶具' });
  assert.match(project.timelineXml, /name="A&amp;B"/);
  assert.match(project.timelineXml, /%E8%8C%B6%E9%A6%86%20%231.mp4/);
  assert.match(project.timelineXml, /offset="3003\/30000s" duration="2002\/30000s"/);
  assert.match(project.timelineXml, /start="107999892\/30000s"/);
  assert.equal(project.shots.length, 2);
  assert.match(project.shots[1].instruction, /拍摄茶具/);
  assert.equal((project.timelineXml.match(/<marker\b/g) || []).length, 2);
});

test('real local media yields two measured shots, images and sound without a model', async t => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('python3', ['-E', '-B', '-c', 'import sys, numpy, cv2; assert sys.version_info >= (3,10)'], { stdio: 'ignore' });
  } catch { t.skip('requires rea-video runtime (FFmpeg, Python 3.10+, numpy, OpenCV)'); return; }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rea-fixture-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, '镜头.mp4');
  const subtitle = path.join(temp, 'dialogue.srt');
  await fs.writeFile(subtitle, '1\n00:00:00,100 --> 00:00:00,800\n第一段\n\n2\n00:00:01,100 --> 00:00:01,800\n第二段\n');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=24:d=1',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=24:d=1', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2',
    '-i', subtitle, '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a', '-map', '3:s', '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'mov_text', source]);
  const dir = path.join(temp, 'report');
  const report = await analyzeVideo({ filePath: source, workDir: dir, title: '样片', sourceUrl: 'https://www.douyin.com/video/1' });
  assert.equal(report.engine, 'rea-video');
  assert.equal(report.shots.length, 2);
  assert.equal(report.shots[0].end, report.shots[1].start);
  assert.match(report.shots[0].visual, /红/);
  assert.match(report.shots[1].visual, /蓝/);
  assert.match(report.shots[0].subtitles, /第一段/);
  assert.match(report.shots[1].subtitles, /第二段/);
  assert.match(report.shots[0].sound, /dBFS/);
  assert.match(report.shots[1].editing, /硬切/);
  assert.equal((await fs.readFile(path.join(dir, report.shots[0].frame))).readUInt16BE(0), 0xffd8);
  assert.equal(await fs.readFile(path.join(dir, 'VIDEO.md'), 'utf8'), exportBreakdownMarkdown(report));
});

for (const mode of ['abort', 'timeout']) {
  test(`analysis ${mode} stops a parent's independent long-running child`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-media-tree-'));
    const ready = path.join(dir, 'ready');
    const grandchild = 'require("fs").writeFileSync(process.argv[1], String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
    const parent = 'require("child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], {stdio:"ignore"}); setInterval(() => {}, 1000)';
    const controller = new AbortController();
    let grandPid;
    t.after(async () => {
      controller.abort();
      if (grandPid) { try { process.kill(grandPid, 'SIGKILL'); } catch {} }
      await fs.rm(dir, { recursive: true, force: true });
    });
    const result = runBreakdownTool(process.execPath, ['-e', parent, grandchild, ready], {
      signal: controller.signal, timeout: mode === 'timeout' ? 1800 : 10_000, maxBuffer: 8192,
    });
    const stopped = assert.rejects(result, error => mode === 'timeout' ? error.code === 'ETIMEDOUT' : error.name === 'AbortError');
    for (let i = 0; i < 100 && !grandPid; i++) {
      grandPid = Number(await fs.readFile(ready, 'utf8').catch(() => ''));
      if (!grandPid) await delay(15);
    }
    assert.ok(grandPid > 0, 'nested process started');
    if (mode === 'abort') controller.abort();
    await stopped;
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      try { process.kill(grandPid, 0); }
      catch (error) { gone = error.code === 'ESRCH'; }
      if (!gone) await delay(15);
    }
    assert.ok(gone, 'nested process was reaped');
    grandPid = null;
  });
}

test('captions from archived evidence are editable, timecode-aligned and separately bounded by each cut', () => {
  const common = { id: 1, start: 0, end: 1, typography: '0.0–2.0s　花字', visual: '画面', editing: '', sound: '', overlays: '' };
  const legacy = '0.5–1.4s　甲&B\n第二行\n下方文字（待核实字幕） 0.6–1.5s　疑似花字';
  const report = { duration: 2, width: 640, height: 480, frameRate: '25/1', sourceTimecode: '01:00:00:00',
    shots: [{ ...common, subtitles: legacy }, { ...common, id: 2, start: 1, end: 2, subtitles: legacy }] };
  const { timelineXml } = buildCloneProject(report, { filePath: path.resolve('orig.mp4') });
  const elements = [...timelineXml.matchAll(/<caption\b[^>]*>[\s\S]*?<\/caption>/g)].map(m => m[0]);
  assert.equal(elements.length, 2);
  assert.match(elements[0], /offset="90013\/25s" duration="12\/25s"/);
  assert.match(elements[1], /offset="90025\/25s" duration="10\/25s"/);
  for (const caption of elements) {
    assert.match(caption, /role="字幕\?captionFormat=ITT.zh"/);
    assert.match(caption, /<text placement="bottom">甲&amp;B\n第二行<\/text>/);
    assert.doesNotMatch(caption, /花字|待核实|画面/);
  }
});

test('structured captions keep source precision, skip unconfirmed screen text and retain sub-frame cues', () => {
  const report = { duration: 1, width: 640, height: 480, frameRate: '25/1',
    shots: [{ id: 1, start: 0, end: 1, subtitles: '0.1–0.8s　历史近似值',
      subtitleCues: [{ start: 0.126, end: 0.764, text: '1 < 2' }, { start: 0.931, end: 0.932, text: '尾' },
        { start: 2, end: 5, text: '越界' }, { start: 0.8, end: 0.1, text: '反向' }] }] };
  const { timelineXml } = buildCloneProject(report, { filePath: path.resolve('orig.mp4') });
  const elements = [...timelineXml.matchAll(/<caption\b[^>]*>[\s\S]*?<\/caption>/g)].map(m => m[0]);
  assert.equal(elements.length, 2);
  assert.match(elements[0], /offset="3\/25s" duration="16\/25s".*1 &lt; 2/);
  assert.match(elements[1], /offset="23\/25s" duration="1\/25s".*尾/);
  report.shots[0].subtitleCues = [];
  assert.doesNotMatch(buildCloneProject(report, { filePath: path.resolve('orig.mp4') }).timelineXml, /<caption\b/);
});

test('watch-lite extracts bounded keyframes, cut rhythm, and embedded subtitles without Python/OpenCV', async t => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
  } catch { t.skip('requires FFmpeg and ffprobe'); return; }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-watch-lite-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'sample.mp4');
  const subtitle = path.join(temp, 'sub.srt');
  await fs.writeFile(subtitle, '1\n00:00:00,100 --> 00:00:00,850\n前3秒抓住疼痛焦虑\n\n2\n00:00:01,100 --> 00:00:01,850\n机构仪器扫码验真\n');
  await run('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=24:d=1',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=24:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2',
    '-i', subtitle,
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-map', '2:a', '-map', '3:s',
    '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'mov_text',
    source,
  ]);
  const dir = path.join(temp, 'report');
  const report = await analyzeVideoWatchLite({
    filePath: source,
    workDir: dir,
    title: '精简抽帧样片',
    sourceUrl: 'https://www.douyin.com/video/7400000000000000099',
    runTool: runBreakdownTool,
  });
  assert.equal(report.engine, 'watch-lite');
  assert.ok(report.shots.length >= 2 && report.shots.length <= 12);
  assert.equal(report.hasAudio, true);
  assert.equal(report.cutRhythm.cutCount, report.shots.length - 1);
  assert.ok(report.cutRhythm.avgShotSeconds > 0);
  assert.match(report.shots[0].visual, /红/);
  assert.match(report.shots[1].visual, /蓝/);
  assert.match(report.shots[0].subtitles, /前3秒抓住疼痛焦虑/);
  assert.match(report.shots[1].subtitles, /机构仪器扫码验真/);
  assert.match(report.shots[0].sound, /LUFS/);
  assert.equal((await fs.readFile(path.join(dir, report.shots[0].frame))).readUInt16BE(0), 0xffd8);
  assert.equal(await fs.readFile(path.join(dir, 'VIDEO.md'), 'utf8'), exportBreakdownMarkdown(report));
});
