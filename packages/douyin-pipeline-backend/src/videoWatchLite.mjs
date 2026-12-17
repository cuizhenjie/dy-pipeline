import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { exportBreakdownMarkdown } from './videoBreakdownExport.mjs';

export const MAX_WATCH_SHOTS = 12;
const SCENE_THRESHOLD = 0.28;
const MIN_SHOT_SECONDS = 0.55;
const MAX_SINGLE_SHOT_SECONDS = 9.0;

const failure = (message, status = 422) => Object.assign(new Error(message), { status, code: 'video_breakdown_unavailable' });

export function computeCutRhythm(shots, duration) {
  const list = Array.isArray(shots) ? shots : [];
  const totalDuration = Number.isFinite(duration) && duration > 0
    ? duration
    : (list.at(-1)?.end ?? 0);
  const cutCount = Math.max(0, list.length - 1);
  const avgShotSeconds = list.length && totalDuration > 0
    ? Number((totalDuration / list.length).toFixed(2))
    : null;
  const cutsPerMinute = totalDuration > 0
    ? Number(((cutCount / totalDuration) * 60).toFixed(2))
    : null;
  const golden3sCuts = list.filter((s, idx) => idx > 0 && Number.isFinite(s.start) && s.start <= 3.0).length;
  return { cutCount, avgShotSeconds, cutsPerMinute, golden3sCuts };
}

function classifyPixelColor(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  if (lum < 38 && delta < 30) return '黑';
  if (lum > 220 && delta < 25) return '白';
  if (delta < 24) return '灰';
  let hue = 0;
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  if (hue < 18 || hue >= 342) return r > 180 && g > 110 && b > 120 ? '粉' : '红';
  if (hue < 45) return lum < 120 ? '棕' : '橙';
  if (hue < 75) return '黄';
  if (hue < 165) return '绿';
  if (hue < 195) return '青';
  if (hue < 255) return '蓝';
  return hue < 310 ? '紫' : '粉';
}

function analyzeRgbThumbnail(rgbBuffer) {
  if (!Buffer.isBuffer(rgbBuffer) || rgbBuffer.length < 3) {
    return { dominantColor: '灰', avgLuma: 128, bins: null, vec: null };
  }
  const pixelCount = Math.floor(rgbBuffer.length / 3);
  const counts = new Map();
  let lumaSum = 0;
  for (let i = 0; i < pixelCount * 3; i += 3) {
    const r = rgbBuffer[i];
    const g = rgbBuffer[i + 1];
    const b = rgbBuffer[i + 2];
    lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
    const label = classifyPixelColor(r, g, b);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  let dominantColor = '灰';
  let bestCount = -1;
  for (const [label, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      dominantColor = label;
    }
  }
  return {
    dominantColor,
    avgLuma: Math.round(lumaSum / pixelCount),
    vec: rgbBuffer.subarray(0, pixelCount * 3),
  };
}

function frameDistance(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length || !vecA.length) return null;
  let diff = 0;
  for (let i = 0; i < vecA.length; i += 1) diff += Math.abs(vecA[i] - vecB[i]);
  return Number((diff / (vecA.length * 255)).toFixed(4));
}

function parseSceneCutTimes(stderr) {
  const times = [];
  for (const line of String(stderr || '').split(/\r?\n/)) {
    const m = /pts_time:([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (m) times.push(Number(m[1]));
  }
  return [...new Set(times.filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
}

function parseSrtCues(srtText) {
  const cues = [];
  const toSeconds = stamp => {
    const [h, m, s] = stamp.replace(',', '.').split(':');
    return Number(h) * 3600 + Number(m) * 60 + Number(s);
  };
  for (const block of String(srtText || '').trim().replace(/\r/g, '').split(/\n\s*\n/)) {
    const match = /(\d{2,}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2,}:\d{2}:\d{2}[,.]\d{3})[^\n]*\n([\s\S]+)/.exec(block);
    if (match) {
      cues.push({ start: toSeconds(match[1]), end: toSeconds(match[2]), text: match[3].trim() });
    }
  }
  return cues;
}

function parseLoudness(stderr) {
  const text = String(stderr || '');
  const summaryIndex = text.lastIndexOf('Summary:');
  const scope = summaryIndex >= 0 ? text.slice(summaryIndex) : text;
  const integrated = [...scope.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/gi)].pop();
  const peak = [...scope.matchAll(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/gi)].pop();
  return {
    integrated: integrated ? Number(integrated[1]) : null,
    peak: peak ? Number(peak[1]) : null,
  };
}

export function buildBoundedShotSegments(duration, rawCuts, { maxShots = MAX_WATCH_SHOTS } = {}) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const cleanCuts = rawCuts
    .filter(t => Number.isFinite(t) && t > 0.25 && t < duration - 0.25)
    .sort((a, b) => a - b);

  // Merge ultra-short flashes (< MIN_SHOT_SECONDS) except preserving early hook cut (~1-3s).
  const mergedCuts = [];
  for (const cut of cleanCuts) {
    const prev = mergedCuts.at(-1) ?? 0;
    if (cut - prev >= MIN_SHOT_SECONDS) mergedCuts.push(cut);
  }

  // Claude-Video /watch principle: guarantee Golden 0-3s cue shot even for talking-head one-shot videos.
  if (duration >= 3.2 && (!mergedCuts.length || mergedCuts[0] > 3.2)) {
    mergedCuts.unshift(Number(Math.min(2.6, duration * 0.35).toFixed(3)));
  }

  let boundaries = [0, ...mergedCuts, duration];

  // Subdivide overly long single segments when budget allows so visual evidence tracks the progression.
  const subdivided = [boundaries[0]];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const span = end - start;
    if (span > MAX_SINGLE_SHOT_SECONDS) {
      const pieces = Math.min(4, Math.ceil(span / MAX_SINGLE_SHOT_SECONDS));
      for (let p = 1; p < pieces; p += 1) {
        subdivided.push(Number((start + (span * p) / pieces).toFixed(3)));
      }
    }
    subdivided.push(end);
  }
  boundaries = subdivided;

  // Enforce strict upper bound (default 12 shots) by merging shortest interior boundaries first.
  while (boundaries.length - 1 > maxShots) {
    let minSpan = Infinity;
    let removeIdx = 1;
    for (let i = 1; i < boundaries.length - 1; i += 1) {
      const span = boundaries[i + 1] - boundaries[i - 1];
      if (span < minSpan) {
        minSpan = span;
        removeIdx = i;
      }
    }
    boundaries.splice(removeIdx, 1);
  }

  const shots = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = Number(boundaries[i].toFixed(4));
    const end = Number(boundaries[i + 1].toFixed(4));
    if (end <= start) continue;
    const cutOrigin = cleanCuts.some(c => Math.abs(c - start) < 0.08) ? 'scene' : (i === 0 ? 'start' : 'pacing');
    shots.push({ id: shots.length + 1, start, end, duration: Number((end - start).toFixed(4)), cutOrigin });
  }
  return shots;
}

function cuesForShot(cues, shot) {
  return cues.filter(c => {
    const overlap = Math.min(c.end, shot.end) - Math.max(c.start, shot.start);
    return overlap > 0 && overlap >= Math.min(0.12, (c.end - c.start) / 2, shot.duration / 2);
  });
}

export async function analyzeVideoWatchLite({ filePath, workDir, sourceUrl = '', title = '', downloadId, signal, runTool }) {
  signal?.throwIfAborted();
  await mkdir(workDir, { recursive: true });
  const dir = path.resolve(workDir);
  const env = {
    ...process.env,
    PATH: [...new Set([...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : [])])].join(path.delimiter),
  };

  const probeRes = await runTool('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath,
  ], { env, cwd: dir, signal, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });

  let info = {};
  try { info = JSON.parse(probeRes.stdout || '{}'); } catch { info = {}; }
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const videoStream = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!videoStream) throw failure('素材缺少可用视频流，无法完成拆解。');
  const audioStream = streams.find(s => s.codec_type === 'audio');
  const subtitleStream = streams.find(s => s.codec_type === 'subtitle' && ['mov_text', 'subrip', 'webvtt', 'ass', 'ssa', 'text'].includes(s.codec_name));

  const duration = Number(info.format?.duration || videoStream.duration || 0);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 600.1) {
    throw failure('请使用时长在 10 分钟以内的短视频素材。');
  }
  const width = Number(videoStream.width) || 0;
  const height = Number(videoStream.height) || 0;
  if (width < 2 || height < 2) throw failure('不支持该素材的视频画幅。');
  const frameRate = String(videoStream.avg_frame_rate || videoStream.r_frame_rate || '30/1');
  const sourceTimecode = videoStream.tags?.timecode || info.format?.tags?.timecode || undefined;

  const warnings = [
    '当前使用纯 Node + FFmpeg 轻量视听抽帧模式（watch-lite，最多保留 12 个关键镜头），零 Python/OpenCV 依赖。',
  ];

  // Extract scene cuts (FFmpeg showinfo writes pts_time lines to stderr)
  let rawCuts = [];
  try {
    const cutRes = await runTool('ffmpeg', [
      '-nostdin', '-hide_banner', '-i', filePath,
      '-vf', `select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
      '-an', '-f', 'null', '-',
    ], { env, cwd: dir, signal, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    rawCuts = parseSceneCutTimes(cutRes.stderr);
  } catch (error) {
    signal?.throwIfAborted();
    warnings.push('切点探测未完整执行，已按黄金前 3 秒与均分节拍抽帧：' + (error.message || '未知错误'));
  }

  const segments = buildBoundedShotSegments(duration, rawCuts, { maxShots: MAX_WATCH_SHOTS });
  if (!segments.length) throw failure('未能从素材划分有效镜头。');

  // Extract embedded subtitle track if present
  let embeddedCues = [];
  if (subtitleStream) {
    try {
      const srtRes = await runTool('ffmpeg', [
        '-nostdin', '-v', 'error', '-i', filePath,
        '-map', `0:${Number(subtitleStream.index)}`, '-c:s', 'srt', '-f', 'srt', '-',
      ], { env, cwd: dir, signal, timeout: 30_000, maxBuffer: 1024 * 1024 });
      embeddedCues = parseSrtCues(srtRes.stdout);
    } catch {
      signal?.throwIfAborted();
      warnings.push('素材内嵌字幕读取失败，可对照关键帧画面或文案分析。');
    }
  } else {
    warnings.push('视频未携带内嵌软字幕流，字幕栏显示抽样提示，可开启视觉模型识别或结合原片文案对照。');
  }

  // Overall audio loudness measurement
  let audioSummary = audioStream ? '检测到音轨，响度测量未返回数值。' : '素材没有可用音轨。';
  if (audioStream) {
    try {
      const audioRes = await runTool('ffmpeg', [
        '-nostdin', '-hide_banner', '-i', filePath,
        '-af', 'ebur128=peak=true', '-f', 'null', '-',
      ], { env, cwd: dir, signal, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 });
      const { integrated, peak } = parseLoudness(audioRes.stderr);
      if (integrated !== null) {
        audioSummary = `全片综合响度 ${integrated.toFixed(1)} LUFS / 真峰 ${peak !== null ? peak.toFixed(1) : '—'} dBFS（适合人声口播对齐）。`;
      }
    } catch {
      signal?.throwIfAborted();
      audioSummary = '检测到音轨（响度统计跳过）。';
    }
  }

  // Extract bounded JPEG keyframe + 16x16 RGB fingerprint per shot
  const shots = [];
  let prevVec = null;
  const targetWidth = Math.min(width, 640);
  for (const seg of segments) {
    signal?.throwIfAborted();
    const mid = Number(((seg.start + seg.end) / 2).toFixed(3));
    const frameName = `frame-${String(seg.id).padStart(3, '0')}.jpg`;
    const framePath = path.join(dir, frameName);
    await runTool('ffmpeg', [
      '-nostdin', '-v', 'error', '-y', '-ss', String(mid), '-i', filePath,
      '-vf', `scale=${targetWidth}:-2`, '-frames:v', '1', '-q:v', '5', framePath,
    ], { env, cwd: dir, signal, timeout: 30_000, maxBuffer: 256 * 1024 });
    await access(framePath, constants.R_OK);

    let thumbStats = { dominantColor: '灰', avgLuma: 128, vec: null };
    const rgbTmp = path.join(dir, `.tmp-thumb-${seg.id}.rgb`);
    try {
      await runTool('ffmpeg', [
        '-nostdin', '-v', 'error', '-y', '-i', framePath,
        '-vf', 'scale=16:16:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', rgbTmp,
      ], { env, cwd: dir, signal, timeout: 15_000, maxBuffer: 64 * 1024 });
      const raw = await readFile(rgbTmp);
      thumbStats = analyzeRgbThumbnail(raw);
    } catch {
      signal?.throwIfAborted();
    } finally {
      await rm(rgbTmp, { force: true }).catch(() => {});
    }

    const delta = prevVec && thumbStats.vec ? frameDistance(prevVec, thumbStats.vec) : null;
    prevVec = thumbStats.vec;

    const matchedCues = cuesForShot(embeddedCues, seg);
    const subtitleLines = matchedCues.map(c => `${c.start.toFixed(1)}–${c.end.toFixed(1)}s　${c.text}`);

    let editingNote;
    if (seg.id === 1) editingNote = `片头开场（0–3s 抓停锚点） · 镜头时长 ${seg.duration.toFixed(2)} 秒`;
    else if (seg.cutOrigin === 'scene') editingNote = `硬切转场 · 镜头时长 ${seg.duration.toFixed(2)} 秒${delta !== null ? `（画面变化 ${(delta * 100).toFixed(0)}%）` : ''}`;
    else editingNote = `节拍推进采样 · 镜头时长 ${seg.duration.toFixed(2)} 秒`;

    const orient = height > width ? '竖屏 9:16' : width > height ? '横屏' : '方屏';
    const visualText = `代表帧以${thumbStats.dominantColor}色为主（${orient}，均值亮度 ${thumbStats.avgLuma}/255），采样于 ${mid.toFixed(1)}s。`;

    shots.push({
      id: seg.id,
      start: seg.start,
      end: seg.end,
      frame: frameName,
      visual: visualText,
      subtitleCues: matchedCues.map(c => ({ start: c.start, end: c.end, text: c.text })),
      subtitles: subtitleLines.join('\n') || '抽样帧中尚未识别出连续字幕。',
      typography: '轻量模式未运行 OCR，可核对上方代表帧花字或启用视觉模型解读。',
      overlays: '未运行重型贴纸检测，请结合关键帧确认画中画与贴纸位置。',
      editing: editingNote,
      sound: audioSummary,
    });
  }

  const totalDuration = Number(duration.toFixed(4));
  const report = {
    version: 1,
    engine: 'watch-lite',
    sourceUrl,
    title,
    downloadId,
    duration: totalDuration,
    width,
    height,
    frameRate,
    hasAudio: Boolean(audioStream),
    ...(sourceTimecode ? { sourceTimecode } : {}),
    cutRhythm: computeCutRhythm(shots, totalDuration),
    warnings,
    shots,
  };

  await writeFile(path.join(dir, 'VIDEO.md'), exportBreakdownMarkdown(report), 'utf8');
  return report;
}
