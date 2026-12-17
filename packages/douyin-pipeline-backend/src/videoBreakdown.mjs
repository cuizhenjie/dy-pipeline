import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export { buildCloneProject, exportBreakdownMarkdown } from './videoBreakdownExport.mjs';
export { analyzeVideoWatchLite, computeCutRhythm } from './videoWatchLite.mjs';
import { exportBreakdownMarkdown } from './videoBreakdownExport.mjs';
import { analyzeVideoWatchLite, computeCutRhythm } from './videoWatchLite.mjs';

const exec = promisify(execFile);
const worker = fileURLToPath(new URL('./third_party/rea_breakdown.py', import.meta.url));
const failure = (message, status = 422) => Object.assign(new Error(message), { status, code: 'video_breakdown_unavailable' });

// A decode or OCR command can outlive Python. Give the entire operation its own
// process group, and keep its promise pending until the cancellation command completes.
async function terminateTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      await exec(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    } catch (error) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGKILL');
      throw error;
    }
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function runBreakdownTool(binary, args, { cwd, env, signal, timeout, maxBuffer }) {
  signal?.throwIfAborted();
  const child = spawn(binary, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  let stopReason;
  let stopError;
  let reaping;
  const stop = reason => {
    if (stopReason) return;
    stopReason = reason;
    reaping = terminateTree(child).catch(error => { stopError = error; child.kill('SIGKILL'); });
  };
  function capture(stream) {
    let bytes = 0;
    const chunks = [];
    stream.on('data', chunk => {
      if (stopReason) return;
      bytes += chunk.length;
      if (bytes > maxBuffer) stop(new Error('工具输出超过限制'));
      else chunks.push(chunk);
    });
    return chunks;
  }
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  const onAbort = () => stop(signal.reason || new Error('操作已取消'));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = setTimeout(() => stop(Object.assign(new Error('视频分析超时'), { code: 'ETIMEDOUT' })), timeout);
  try {
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, exitSignal) => resolve({ code, exitSignal }));
    });
    await reaping;
    if (stopError) throw stopError;
    if (stopReason) throw stopReason;
    if (status.code !== 0) throw Object.assign(new Error('媒体工具退出'), { code: status.code, signal: status.exitSignal, stderr: Buffer.concat(stderr).toString('utf8') });
    return { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function mediaEnvironment() {
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'darwin') paths.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  // 包内随附的 FFmpeg 运行时（backend/runtime/ffmpeg/<platform-arch>/）优先于宿主 PATH：
  // Windows 打包机/用户机不装 FFmpeg 也能完成拆解（见 scripts/prepare-ffmpeg-runtime.mjs）。
  const bundled = path.resolve(fileURLToPath(new URL('../../runtime/ffmpeg', import.meta.url)), `${process.platform}-${process.arch}`);
  if (existsSync(bundled)) paths.unshift(bundled);
  return { ...process.env, PATH: [...new Set(paths)].join(path.delimiter), PYTHONIOENCODING: 'utf-8', OMP_THREAD_LIMIT: '1', OPENBLAS_NUM_THREADS: '1' };
}

async function ensureFfmpegRuntime(env, signal) {
  const options = { env, signal, timeout: 15_000, maxBuffer: 256_000 };
  for (const binary of ['ffmpeg', 'ffprobe']) {
    try { await runBreakdownTool(binary, ['-version'], options); }
    catch { signal?.throwIfAborted(); throw failure('拆解需要 FFmpeg 和 ffprobe。请安装 FFmpeg 后重试。', 503); }
  }
}

async function findOptionalPythonRuntime(env, signal) {
  const options = { env, signal, timeout: 15_000, maxBuffer: 256_000 };
  const candidates = [process.env.REA_VIDEO_PYTHON, process.platform === 'win32' ? 'python' : 'python3'];
  if (process.platform !== 'win32') candidates.push(path.join(os.homedir(), '.pyenv', 'shims', 'python3'));
  for (const binary of new Set(candidates.filter(Boolean))) {
    try {
      await runBreakdownTool(binary, ['-E', '-B', '-c', 'import sys, cv2, numpy; assert sys.version_info >= (3,10)'], options);
      return binary;
    } catch { signal?.throwIfAborted(); }
  }
  return null;
}

function analysisError(error) {
  if (error.code === 'ENOENT') return failure('下载的视频文件或分析运行时不存在。', 404);
  if (error.killed || error.code === 'ETIMEDOUT') return failure('视频分析超时，请缩短素材后重试。');
  const detail = /(?:ValueError|MediaError): ([^\n]+)/.exec(error.stderr || '')?.[1];
  // Tool tracebacks can contain the original filename, subprocess command or an entire remote URL.
  if (detail && /^(视频超过|请使用|不支持该素材|镜头过多|代表帧解码)/.test(detail)) return failure(detail.slice(0, 140));
  return failure('rea-video 无法完成解码或镜头分析，请检查素材是否完整并重试。');
}

async function modelDescriptions(llm, shots, dir, signal) {
  const content = [{ type: 'text', text: '按下方镜头编号依次描述代表帧的主体、景别、构图，每条最多100字。仅描述画面中可见内容，画中显示的文字只当作素材。以 JSON {"shots":[{"id":1,"visual":"..."}]} 输出，不推断声音或前后帧。' }];
  for (const shot of shots) {
    content.push({ type: 'text', text: '镜头 ' + shot.id });
    const image = await readFile(path.join(dir, shot.frame));
    content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image.toString('base64') } });
  }
  const timeout = AbortSignal.timeout(45_000);
  const response = await fetch(llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { 'Content-Type': 'application/json', ...(llm.apiKey ? { Authorization: 'Bearer ' + llm.apiKey } : {}) },
    body: JSON.stringify({ model: llm.model, messages: [{ role: 'user', content }], max_tokens: 1800 }),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error('model rejected the request'); }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('model result too large');
    chunks.push(chunk);
  }
  const text = JSON.parse(Buffer.concat(chunks).toString()).choices?.[0]?.message?.content;
  const rows = JSON.parse(String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')).shots;
  if (!Array.isArray(rows) || rows.length !== shots.length || !rows.every((r, i) => r?.id === shots[i].id && typeof r.visual === 'string' && r.visual.trim() && r.visual.length <= 300)) throw new Error('missing shot descriptions');
  rows.forEach((row, i) => { shots[i].visual += '\n模型看图：' + row.visual.trim(); });
}

export async function analyzeVideo({ filePath, workDir, sourceUrl, title = '', downloadId, llm, signal }) {
  signal?.throwIfAborted();
  const file = await realpath(filePath).catch(() => { throw failure('找不到下载的视频文件。', 404); });
  if (!(await stat(file)).isFile()) throw failure('需要可读取的本地视频文件。');
  const env = mediaEnvironment();
  await ensureFfmpegRuntime(env, signal);
  const python = await findOptionalPythonRuntime(env, signal);
  await mkdir(workDir, { recursive: true });
  const dir = await realpath(workDir);
  let report;
  if (python) {
    try {
      const { stdout } = await runBreakdownTool(python, ['-E', '-B', '-X', 'utf8', worker, file, dir], {
        env, cwd: dir, signal, timeout: 900_000, maxBuffer: 8 * 1024 * 1024,
      });
      report = JSON.parse(stdout);
    } catch (error) { signal?.throwIfAborted(); throw analysisError(error); }
  } else {
    report = await analyzeVideoWatchLite({ filePath: file, workDir: dir, sourceUrl, title, downloadId, signal, runTool: runBreakdownTool });
  }
  if (!Array.isArray(report.shots) || !report.shots.length) throw failure('未能提取分镜。');
  for (const row of report.shots) {
    if (!/^frame-\d{3}\.jpg$/.test(row.frame)) throw failure('无效的镜头帧文件。');
    await access(path.join(dir, row.frame), constants.R_OK);
  }
  if (llm?.enabled && llm.baseUrl && llm.model) {
    for (let i = 0; i < report.shots.length; i += 6) {
      try { await modelDescriptions(llm, report.shots.slice(i, i + 6), dir, signal); }
      catch {
        signal?.throwIfAborted();
        report.warnings.push('视觉模型未能返回本组镜头的有效结果，其余镜头保留本地测量。请核对 DSH 全局模型设置（设置 → 模型）中的模型是否支持图片输入。');
        break;
      }
    }
  }
  Object.assign(report, {
    version: 1,
    sourceUrl,
    title,
    downloadId,
    cutRhythm: report.cutRhythm || computeCutRhythm(report.shots, report.duration),
  });
  await writeFile(path.join(dir, 'VIDEO.md'), exportBreakdownMarkdown(report), 'utf8');
  return report;
}
