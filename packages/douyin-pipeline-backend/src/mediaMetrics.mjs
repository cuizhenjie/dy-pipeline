// FFmpeg 深度指标：响度 LUFS / 真峰、黑位 p1、切镜率、静音段。
// 口径取自 autoclip 研究（2026-10「什么在驱动播放」）：切点阈值 0.30（X）/0.22（综艺内容区）、
// 停顿 -45dB 且 ≥0.25s、黑位 p1 ≤ 10/255、响度 -14 LUFS ±1、真峰 ≤ -1 dBTP。
// ⚠️ 黑位与切点是**近似测量**（灰度降采样直方图 / 场景差分），输出里带 method 标记，界面照原样说明。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const CUT_THRESHOLD = 0.3
export const SILENCE_NOISE_DB = -45
export const SILENCE_MIN_SECONDS = 0.25
export const BLACK_SAMPLE_WIDTH = 160
export const BLACK_P1_TARGET = 10
export const LOUDNESS_TARGET = -14
export const TRUE_PEAK_TARGET = -1

const toolError = message => Object.assign(new Error(message), { status: 503, code: 'media_metrics_unavailable' })

function capture(bin, args, { signal, timeout = 240_000, maxBuffer = 128 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const err = []
    let settled = false
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value) }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(reject, toolError('深度指标计算超时，请缩短素材后重试。'))
    }, timeout)
    let bytes = 0
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > maxBuffer) { child.kill('SIGKILL'); finish(reject, toolError('深度指标中间数据超过上限。')) }
      else out.push(chunk)
    })
    child.stderr.on('data', chunk => { if (err.length < 400) err.push(chunk) })
    child.on('error', error => {
      clearTimeout(timer)
      finish(reject, error.code === 'ENOENT' ? toolError('深度指标需要 FFmpeg 与 ffprobe，请安装后重试。') : error)
    })
    child.on('close', code => {
      clearTimeout(timer)
      const text = Buffer.concat(err).toString('utf8')
      if (code === 0) finish(resolve, { stdout: Buffer.concat(out), stderr: text })
      else finish(reject, Object.assign(toolError('FFmpeg 解析失败：' + text.split('\n').filter(line => line.trim()).slice(-2).join(' ')), { ffmpegCode: code }))
    })
    if (signal) {
      const abort = () => { child.kill('SIGKILL'); finish(reject, signal.reason ?? new Error('已取消')) }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
  })
}

function parseLoudness(text) {
  // ebur128 每 0.1s 打印一行瞬时值（I:/Peak: 也在其中），必须只取末尾 Summary 块，
  // 否则会读到第一帧的瞬时响度而不是整片综合响度。
  const summaryIndex = text.lastIndexOf('Summary:')
  const scope = summaryIndex >= 0 ? text.slice(summaryIndex) : text
  const integrated = [...scope.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/gi)].pop()
  const peak = [...scope.matchAll(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/gi)].pop()
  const lra = [...scope.matchAll(/LRA:\s*(-?\d+(?:\.\d+)?)/gi)].pop()
  return {
    integrated: integrated ? Number(integrated[1]) : null,
    truePeakDb: peak ? Number(peak[1]) : null,
    lra: lra ? Number(lra[1]) : null,
  }
}

function parseSilence(text) {
  const segments = []
  let start = null
  for (const line of text.split('\n')) {
    const open = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (open) { start = Number(open[1]); continue }
    const close = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (close) {
      const end = Number(close[1])
      segments.push({ start, end, duration: start === null ? 0 : Math.max(0, end - start) })
      start = null
    }
  }
  return segments
}

function parseCutTimes(text) {
  const times = []
  for (const line of text.split('\n')) {
    const hit = /pts_time:([\d.]+)/.exec(line)
    if (hit) times.push(Number(hit[1]))
  }
  return times.sort((a, b) => a - b)
}

function percentileFromHistogram(histogram, total, ratio) {
  if (!total) return null
  const target = total * ratio
  let seen = 0
  for (let value = 0; value < histogram.length; value += 1) {
    seen += histogram[value]
    if (seen >= target) return value
  }
  return histogram.length - 1
}

export async function deepMediaMetrics(filePath, { signal, timeout = 240_000 } = {}) {
  const probe = await capture('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', filePath], { signal, timeout })
  let info = {}
  try { info = JSON.parse(probe.stdout.toString('utf8') || '{}') } catch { info = {} }
  const streams = Array.isArray(info.streams) ? info.streams : []
  const duration = Number(info.format?.duration) || null
  const hasAudio = streams.some(stream => stream.codec_type === 'audio')
  const hasVideo = streams.some(stream => stream.codec_type === 'video')

  const result = {
    file: path.basename(filePath),
    durationSeconds: duration,
    hasAudio,
    hasVideo,
    loudness: null,
    silence: null,
    cuts: null,
    black: null,
    notes: [],
  }
  if (!hasVideo) {
    result.notes.push('素材没有视频轨，无法计算切点与黑位。')
    return result
  }

  // 音频一次遍历同时取响度与静音
  if (hasAudio) {
    const audio = await capture('ffmpeg', ['-nostdin', '-hide_banner', '-i', filePath, '-af', `ebur128=peak=true,silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_SECONDS}`, '-f', 'null', '-'], { signal, timeout })
    const loudness = parseLoudness(audio.stderr)
    const segments = parseSilence(audio.stderr)
    result.loudness = { ...loudness, target: LOUDNESS_TARGET, truePeakTarget: TRUE_PEAK_TARGET }
    const longest = segments.reduce((max, segment) => Math.max(max, segment.duration), 0)
    const tail = segments.length && segments[segments.length - 1].end >= (duration ?? 0) - 0.5 ? segments[segments.length - 1].duration : 0
    result.silence = {
      segments: segments.length,
      longestSeconds: Number(longest.toFixed(2)),
      tailSeconds: Number(tail.toFixed(2)),
      noiseDb: SILENCE_NOISE_DB,
      minSeconds: SILENCE_MIN_SECONDS,
    }
  } else {
    result.notes.push('素材没有音轨，响度与静音指标不可得。')
  }

  // 切镜率：场景差分，阈值同文章（X 0.30）
  const cuts = await capture('ffmpeg', ['-nostdin', '-hide_banner', '-i', filePath, '-vf', `select='gt(scene,${CUT_THRESHOLD})',showinfo`, '-f', 'null', '-'], { signal, timeout })
  const points = parseCutTimes(cuts.stderr)
  const minutes = duration ? duration / 60 : 0
  result.cuts = {
    threshold: CUT_THRESHOLD,
    count: points.length,
    perMinute: minutes ? Number((points.length / minutes).toFixed(2)) : null,
    points: points.slice(0, 60),
    method: '场景差分（近似，阈值 0.30）',
  }

  // 黑位 p1：整片灰度直方图的最暗 1%
  const black = await capture('ffmpeg', ['-nostdin', '-hide_banner', '-i', filePath, '-vf', `scale=${BLACK_SAMPLE_WIDTH}:-2,format=gray`, '-f', 'rawvideo', '-'], { signal, timeout })
  const histogram = new Uint32Array(256)
  let total = 0
  for (const byte of black.stdout) { histogram[byte] += 1; total += 1 }
  const p1 = percentileFromHistogram(histogram, total, 0.01)
  const p50 = percentileFromHistogram(histogram, total, 0.5)
  let dark = 0
  for (let value = 0; value <= 16; value += 1) dark += histogram[value]
  result.black = {
    p1,
    p50,
    darkRatio: total ? Number((dark / total).toFixed(4)) : null,
    sampledPixels: total,
    target: BLACK_P1_TARGET,
    method: `整片 ${BLACK_SAMPLE_WIDTH}px 宽灰度采样直方图（近似）`,
  }
  return result
}

export function metricsCacheKey(filePath, stat) {
  return createHash('sha1').update(`${filePath}|${stat.mtimeMs}|${stat.size}`).digest('hex')
}

export async function cachedMediaMetrics(filePath, { dataDir, signal, timeout } = {}) {
  const { stat } = await import('node:fs/promises')
  const info = await stat(filePath)
  if (!info.isFile()) throw toolError('素材文件不存在，无法计算深度指标。')
  const dir = path.join(dataDir, 'work-analysis')
  const cachePath = path.join(dir, metricsCacheKey(filePath, info) + '.json')
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'))
    if (cached?.file) return { ...cached, cached: true }
  } catch { /* 缓存缺失或损坏：重新计算 */ }
  const metrics = await deepMediaMetrics(filePath, { signal, timeout })
  const payload = { ...metrics, computedAt: new Date().toISOString(), source: filePath }
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(cachePath, JSON.stringify(payload))
  } catch { /* 缓存写失败不影响分析结果 */ }
  return { ...payload, cached: false }
}
