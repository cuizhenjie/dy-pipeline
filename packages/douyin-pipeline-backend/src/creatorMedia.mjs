import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { downloadFile, materialAvailable, materialVersion } from './materialLibrary.mjs';
import { runBreakdownTool } from './videoBreakdown.mjs';
import { CREATOR_LIMITS, SUBTITLE_STYLES, DEFAULT_SUBTITLE_STYLE, DEFAULT_BGM_VOLUME } from './creatorContract.mjs';
import { createJob, updateJob, getJob } from './creatorJobs.mjs';

const MiB = 1024 ** 2;
const maxPixels = 24_000_000;
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const uploads = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
  ['.mp4', 'video/mp4'], ['.mp3', 'audio/mpeg'],
]);
// Never let an uploaded playlist select another resource, even on the local disk.
const formats = new Map([
  ['image/png', 'png_pipe'], ['image/jpeg', 'jpeg_pipe'], ['image/webp', 'webp_pipe'],
  ['video/mp4', 'mov'], ['video/quicktime', 'mov'], ['video/webm', 'matroska'],
  ['audio/mpeg', 'mp3'], ['audio/mp4', 'mov'], ['audio/wav', 'wav'], ['audio/ogg', 'ogg'],
]);
const rightsValues = ['reference', 'licensed', 'owned'];
const fail = (message, status = 400, code = 'invalid_creator_media') => Object.assign(new Error(message), { status, code });
const unavailable = () => fail('素材文件不可用，请重新导入或更换素材。', 409, 'creator_media_unavailable');
const invalidFile = () => fail('文件无法解码或格式不符，请换用完整的 JPG、PNG、MP4 或 MP3 文件。', 422, 'creator_media_invalid_file');
const stopped = () => fail('服务正在停止，请重启后重试。', 503, 'creator_media_stopped');

function metadata({ tags = [], rights = 'reference' }) {
  if (!rightsValues.includes(rights)) throw fail('请指定素材的使用权限。');
  if (!Array.isArray(tags) || tags.length > 8 || tags.some(tag =>
    typeof tag !== 'string' || !tag.trim() || tag.length > 20 || /[\u0000-\u001f\u007f]/u.test(tag))) {
    throw fail('最多添加 8 个标签，每个标签为 1 至 20 个字。');
  }
  return { rights, tags: [...new Set(tags.map(tag => tag.trim()))] };
}

function decode(text, limit) {
  if (typeof text !== 'string' || !text.length || text.length % 4) throw fail('素材编码无效。');
  if (text.length > 4 * Math.ceil(limit / 3)) throw fail('素材文件过大。', 413);
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > limit) throw fail('素材文件过大。', 413);
  if (bytes.toString('base64') !== text) throw fail('素材编码无效。');
  return bytes;
}

function isPng(bytes) {
  return bytes.length >= 33 && bytes.subarray(0, 8).equals(png) && bytes.readUInt32BE(8) === 13
    && bytes.toString('latin1', 12, 16) === 'IHDR';
}

function verifySignature(bytes, mime) {
  const signature = bytes.toString('latin1', 0, 12);
  if ((mime === 'image/png' && !isPng(bytes))
    || (mime === 'image/jpeg' && !signature.startsWith('\xff\xd8\xff'))
    || (mime === 'video/mp4' && signature.slice(4, 8) !== 'ftyp')
    || (mime === 'audio/mpeg' && !signature.startsWith('ID3') && !(bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0))) {
    throw invalidFile();
  }
}

function nameForDisplay(name) {
  return name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/gu, '_').trim().toWellFormed();
}

function localInput(file, mime) {
  const format = formats.get(mime);
  if (!format) throw fail('该素材格式暂不支持合成，请换用 JPG、PNG、MP4 或 MP3。', 415);
  return ['-protocol_whitelist', 'file', '-f', format, '-threads', '2', '-max_pixels', String(maxPixels), '-i', file];
}

const ffmpegArgs = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-max_alloc', String(128 * MiB),
  '-filter_threads', '2', '-filter_complex_threads', '2'];
async function tool(binary, args, cwd, signal) {
  const extra = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : [];
  const env = { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(path.delimiter) };
  try {
    return await runBreakdownTool(binary, args, { cwd, signal, env, timeout: binary === 'ffprobe' ? 12_000 : 60_000, maxBuffer: 128 * 1024 });
  } catch (error) {
    if (signal.aborted) throw stopped();
    if (error.code === 'ENOENT') throw fail('需要安装包含 ffprobe 的 FFmpeg。安装后请重试。', 503, 'creator_ffmpeg_missing');
    if (error.code === 'ETIMEDOUT') throw fail('媒体处理超时，请缩短视频或降低素材分辨率后重试。', 422, 'creator_media_timeout');
    // Neither command output nor filesystem paths belong in a public job record.
    throw invalidFile();
  }
}

async function probe(file, mime, signal) {
  const audio = mime.startsWith('audio/');
  const { stdout } = await tool('ffprobe', ['-v', 'error', '-max_alloc', String(128 * MiB),
    '-select_streams', audio ? 'a:0' : 'V:0',
    '-show_entries', 'stream=codec_name,width,height,duration,nb_frames:format=duration',
    '-of', 'json', ...localInput(file, mime)], path.dirname(file), signal);
  const { streams, format } = JSON.parse(stdout);
  const stream = streams?.[0];
  if (!stream?.codec_name || (mime === 'audio/mpeg' && stream.codec_name !== 'mp3')) throw invalidFile();
  if (!audio && (!(stream.width >= 2 && stream.height >= 2) || stream.width > 8192 || stream.height > 8192
    || stream.width * stream.height > maxPixels)) throw fail('图片或视频尺寸超出范围，单边最多 8192 像素，最多 2400 万像素。', 422);
  if (!mime.startsWith('image/') && !(Number(format?.duration) > 0)) throw invalidFile();
  return stream;
}

async function fingerprint(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function renderShot(dir, index, shot, layer, source, subLayer, signal) {
  const card = path.join(dir, `layer-${index}.png`);
  await writeFile(card, layer, { signal, flag: 'wx' });
  let subFile = null;
  if (subLayer) {
    subFile = path.join(dir, `sub-${index}.png`);
    await writeFile(subFile, subLayer, { signal, flag: 'wx' });
  }
  const args = [...ffmpegArgs];
  if (source) args.push(...localInput(source.path, source.mime));
  args.push(...localInput(card, 'image/png'));
  if (subFile) args.push(...localInput(subFile, 'image/png'));
  // Crop before resizing. This bounds temporary frames even with extreme source aspect ratios.
  const duration = shot.seconds.toFixed(1);
  const frames = Math.round(shot.seconds * 30);
  const timeline = `setpts=PTS-STARTPTS,fps=30,tpad=stop_mode=clone:stop_duration=${duration},trim=end_frame=${frames}`;
  let graph;
  if (source) {
    const chain = ['[base][1:v:0]overlay=0:0:eof_action=repeat[v1]'];
    let last = 'v1';
    if (subFile) {
      chain.push('[v1][2:v:0]overlay=0:0:eof_action=repeat:format=auto[v2]');
      last = 'v2';
    }
    chain.push(`[${last}]format=yuv420p[out]`);
    graph = `[0:V:0]crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)',scale=720:1280,setsar=1,${timeline}[base];`
      + chain.join(';');
  } else if (subFile) {
    graph = `[0:v:0]setsar=1,${timeline}[base];[base][1:v:0]overlay=0:0:eof_action=repeat:format=auto,format=yuv420p[out]`;
  } else {
    graph = `[0:v:0]setsar=1,${timeline},format=yuv420p[out]`;
  }
  args.push('-filter_complex', graph, '-map', '[out]', '-an', '-frames:v', String(frames),
    '-c:v', 'libx264', '-threads', '3', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-r', '30', '-map_metadata', '-1', `shot-${index}.mp4`);
  await tool('ffmpeg', args, dir, signal);
}

async function assemble(dir, shots, tracks, signal) {
  // Only internally generated relative basenames are accepted by the concat demuxer.
  const manifest = shots.map((_, i) => `file 'shot-${i}.mp4'\n`).join('');
  await writeFile(path.join(dir, 'shots.txt'), manifest, { signal, flag: 'wx' });
  const frames = shots.reduce((sum, shot) => sum + Math.round(shot.seconds * 30), 0);
  const duration = (frames / 30).toFixed(1);
  const output = path.join(dir, 'film.mp4');
  const base = [...ffmpegArgs, '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'shots.txt'];
  let args;
  if (!tracks.length) {
    args = [...base, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-af', 'asetpts=PTS-STARTPTS,apad',
      '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '160k', '-t', duration,
      '-map_metadata', '-1', '-movflags', '+faststart', output];
  } else {
    const graph = [];
    const labels = [];
    tracks.forEach((track, i) => {
      base.push(...localInput(track.path, track.mime));
      const label = `a${i}`;
      const volume = Math.max(0, Math.min(1, Number(track.volume)));
      graph.push(`[${i + 1}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${volume.toFixed(3)},apad,atrim=0:${duration}[${label}]`);
      labels.push(`[${label}]`);
    });
    let audioMap = '[a0]';
    if (tracks.length > 1) {
      graph.push(`${labels.join('')}amix=inputs=${tracks.length}:duration=longest:normalize=0,atrim=0:${duration}[amix]`);
      audioMap = '[amix]';
    }
    args = [...base, '-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', audioMap, '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', '-t', duration,
      '-map_metadata', '-1', '-movflags', '+faststart', output];
  }
  await tool('ffmpeg', args, dir, signal);
  const video = await probe(output, 'video/mp4', signal);
  if (video.codec_name !== 'h264' || video.width !== 720 || video.height !== 1280 || Number(video.nb_frames) !== frames) {
    throw fail('合成后画面或时长不符，请检查分镜素材后重试。', 422);
  }
  return output;
}

export class CreatorMedia {
  #lifetime = new AbortController();
  #pending = new Map();
  #imports = new Set();
  #queue = Promise.resolve();
  #cancelled = new Set();
  #controllers = new Map();
  #jobDownload = new Map();

  constructor({ db, config }) {
    this.db = db;
    this.dir = config?.dataDir ? path.resolve(config.dataDir, 'downloads') : null;
  }

  #ready() {
    if (this.#lifetime.signal.aborted) throw stopped();
    if (!this.dir) throw fail('请先配置本机数据目录。', 503, 'creator_media_no_directory');
  }

  #writeMetadata(id, { tags, rights }) {
    this.db.db.prepare(`INSERT INTO creator_media(download_id,tags,rights) VALUES(?,?,?)
      ON CONFLICT(download_id) DO UPDATE SET tags=excluded.tags,rights=excluded.rights`)
      .run(id, JSON.stringify(tags), rights);
  }

  annotate(id, body) {
    if (body?.rights === undefined || body.tags === undefined) throw fail('请同时提交标签和使用权限。');
    if (typeof body.metadataVersion !== 'string' || !/^[a-f0-9]{64}$/.test(body.metadataVersion)) {
      throw fail('缺少有效的素材版本，请刷新后再修改。');
    }
    const values = metadata(body);
    return this.db.transaction(() => {
      const row = this.db.getDownload(id);
      if (!row) throw fail('找不到这份素材。', 404, 'download_not_found');
      if (row.status !== 'completed' || this.isBusy(id)) throw fail('素材正在处理中或尚未完成，稍后再修改。', 409, 'creator_media_busy');
      const current = this.db.db.prepare('SELECT tags,rights FROM creator_media WHERE download_id=?').get(id);
      if (body.metadataVersion !== materialVersion(row, current)) {
        throw fail('素材文件、标签或使用权限已更新，请刷新后重新确认。', 409, 'creator_media_conflict');
      }
      this.#writeMetadata(id, values);
      return values;
    });
  }

  async importFile(body) {
    this.#ready();
    if (this.#imports.size >= 3) throw fail('正在导入多份素材，请稍后重试。', 429, 'creator_media_busy');
    const task = this.#import(body);
    this.#imports.add(task);
    try { return await task; } finally { this.#imports.delete(task); }
  }

  async #import({ name, base64, ...options }) {
    if (typeof name !== 'string' || !name.trim() || name.length > 180 || /[/\\]/u.test(name)) throw fail('文件名无效。');
    const display = nameForDisplay(name);
    const extension = path.extname(display).toLowerCase();
    const mime = uploads.get(extension);
    if (!mime) throw fail('请选择 JPG、PNG、MP4 或 MP3 文件。', 415);
    const values = metadata(options);
    const bytes = decode(base64, 24 * MiB);
    verifySignature(bytes, mime);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = randomUUID();
    const file = path.join(this.dir, id + extension);
    const signal = this.#lifetime.signal;
    let created = false, keep = false;
    try {
      await mkdir(this.dir, { recursive: true });
      const handle = await open(file, 'wx', 0o600);
      created = true;
      try { await handle.writeFile(bytes, { signal }); } finally { await handle.close(); }
      await probe(file, mime, signal);
      const stream = mime.startsWith('audio/') ? 'a:0' : 'V:0';
      await tool('ffmpeg', [...ffmpegArgs, ...localInput(file, mime), '-map', '0:' + stream, '-t', '0.1', '-f', 'null', '-'], this.dir, signal);
      this.#ready();
      const result = this.db.transaction(() => {
        // Deduplication never upgrades the original licence or overwrites its tags.
        const duplicate = this.db.db.prepare(`SELECT * FROM media_downloads WHERE sha256=? AND status='completed'
          AND channel='creator_upload' ORDER BY created_at DESC`).all(sha256).find(materialAvailable);
        if (duplicate) return { id: duplicate.download_id };
        this.db.insertDownload({ download_id: id, source_url: '', channel: 'creator_upload', status: 'completed',
          file_name: display, file_path: file, mime_type: mime, bytes: bytes.length, sha256 });
        this.#writeMetadata(id, values);
        return { id };
      });
      keep = result.id === id;
      return result;
    } catch (error) {
      if (signal.aborted) throw stopped();
      if (error.status) throw error;
      throw fail('素材导入失败，请检查本机存储空间和写入权限。', 500, 'creator_import_failed');
    } finally {
      if (created && !keep) await rm(file, { force: true }).catch(() => {});
    }
  }

  assertUsable(id, kind) {
    this.#ready();
    const row = this.db.getDownload(id);
    if (!row || !materialAvailable(row)) throw unavailable();
    const meta = this.db.db.prepare('SELECT rights FROM creator_media WHERE download_id=?').get(id);
    if (!['owned', 'licensed'].includes(meta?.rights)) throw fail('仅供参考的素材不能用于合成，请先确认素材授权。', 409, 'creator_rights_required');
    const { mime } = downloadFile(row, true);
    if (!formats.has(mime) || !(kind === 'audio' ? mime.startsWith('audio/') : /^(image|video)\//.test(mime))) {
      throw fail(kind === 'audio' ? '请选择可用的音频素材。' : '请选择可用的图片或视频素材。', 415, 'creator_media_wrong_type');
    }
    try {
      if (!path.isAbsolute(row.file_path) || path.dirname(realpathSync(row.file_path)) !== realpathSync(this.dir)
        || statSync(row.file_path).size > 512 * MiB) throw unavailable();
    } catch { throw unavailable(); }
    return row;
  }

  // 供项目归档导出使用：只返回可合规使用且在受管目录内的素材文件。
  exportable(id, kind) {
    const row = this.assertUsable(id, kind);
    return downloadFile(row, true);
  }

  isBusy(id) {
    for (const refs of this.#pending.values()) if (refs.has(id)) return true;
    return this.#pending.has(id);
  }

  #progress(jobId, patch) {
    try { updateJob(this.db.db, jobId, patch); } catch { /* 任务状态记录失败不影响合成结果 */ }
  }

  render(project, layers, subtitleLayers) {
    this.#ready();
    if (this.#pending.size >= 3) throw fail('已有 3 个合成任务，请待任务完成后再提交。', 429, 'creator_media_busy');
    const { shots, title } = project;
    if (!Array.isArray(shots) || !shots.length || shots.length > CREATOR_LIMITS.maxShots || !Array.isArray(layers) || layers.length !== shots.length) {
      throw fail('每个镜头都需要一张图层，最多 12 个镜头。');
    }
    const subtitleStyle = project.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE;
    if (!SUBTITLE_STYLES.includes(subtitleStyle)) throw fail('字幕样式无效。', 400, 'invalid_subtitle_style');
    if (subtitleStyle !== 'none' && (!Array.isArray(subtitleLayers) || subtitleLayers.length !== shots.length)) {
      throw fail('启用字幕层时，每个镜头都需要一张字幕图层。', 400, 'subtitle_layers_missing');
    }
    const refs = new Set();
    const inputs = new Map();
    const tracks = [];
    const addVisual = id => {
      if (inputs.has(id)) return;
      const row = this.assertUsable(id, 'visual');
      inputs.set(id, downloadFile(row, true));
      refs.add(id);
    };
    const addTrack = (id, volume) => {
      if (!id) return;
      if (!inputs.has(id)) {
        const row = this.assertUsable(id, 'audio');
        inputs.set(id, downloadFile(row, true));
      }
      refs.add(id);
      tracks.push({ id, volume });
    };
    const bgmVolume = project.bgmVolume == null ? DEFAULT_BGM_VOLUME : Number(project.bgmVolume);
    if (!Number.isFinite(bgmVolume) || bgmVolume < 0 || bgmVolume > 1) {
      throw fail('背景音乐音量需在 0 到 1 之间。', 400, 'invalid_audio_volume');
    }
    let ticks = 0, size = 0, subSize = 0;
    const checkLayer = (text, limit, consumed) => {
      const bytes = decode(text, limit - consumed);
      if (!isPng(bytes) || bytes.readUInt32BE(16) !== CREATOR_LIMITS.videoWidth || bytes.readUInt32BE(20) !== CREATOR_LIMITS.videoHeight) {
        throw fail('图层需要 720 × 1280 的 PNG 图片。');
      }
      return bytes;
    };
    const cards = shots.map(({ seconds, materialId }, i) => {
      if (!Number.isFinite(seconds) || seconds < CREATOR_LIMITS.minShotSeconds || seconds > CREATOR_LIMITS.maxShotSeconds
        || !Number.isInteger(seconds * 10) || (ticks += seconds * 10) > CREATOR_LIMITS.maxTotalSeconds * 10) {
        throw fail('单镜时长需为 0.5 至 15 秒，成片最多 45 秒。');
      }
      if (materialId) addVisual(materialId);
      const bytes = checkLayer(layers[i], CREATOR_LIMITS.maxLayerBytes, size);
      size += bytes.length;
      return bytes;
    });
    const subs = subtitleStyle === 'none' ? null : shots.map((_, i) => {
      const bytes = checkLayer(subtitleLayers[i], CREATOR_LIMITS.maxLayerBytes, subSize);
      subSize += bytes.length;
      return bytes;
    });
    addTrack(project.voiceId, 1);
    addTrack(project.audioId, bgmVolume);
    addTrack(project.sfxId, 1);
    const id = randomUUID();
    let jobId;
    this.db.transaction(() => {
      this.db.insertDownload({ download_id: id, source_url: '', channel: 'creator_render', status: 'queued',
        file_name: nameForDisplay(title || '品牌短片').slice(0, 80).toWellFormed() + '.mp4', mime_type: 'video/mp4' });
      this.#writeMetadata(id, { rights: 'owned', tags: ['品牌成片'] });
      const job = createJob(this.db.db, { projectId: project.id ?? null, kind: 'render', stage: '排队中' });
      jobId = job.id;
    });
    const snapshot = structuredClone(shots);
    this.#pending.set(id, refs);
    this.#jobDownload.set(jobId, id);
    this.#queue = this.#queue.then(() => this.#run(id, jobId, snapshot, cards, subs, inputs, tracks))
      .catch(error => console.warn('[creator] 无法记录合成任务状态，下次启动时将恢复为失败。', error?.message || ''))
      .finally(() => {
        this.#pending.delete(id);
        this.#controllers.delete(jobId);
        this.#jobDownload.delete(jobId);
        this.#cancelled.delete(jobId);
      });
    return { id, jobId };
  }

  cancel(jobId) {
    const job = getJob(this.db.db, jobId);
    if (!job) throw fail('找不到这个合成任务。', 404, 'creator_job_not_found');
    if (!['queued', 'running'].includes(job.status)) return job;
    this.#cancelled.add(jobId);
    const downloadId = this.#jobDownload.get(jobId);
    if (job.status === 'queued') {
      if (downloadId && this.db.getDownload(downloadId)) {
        this.db.updateDownload(downloadId, { status: 'failed', error: '已取消合成。' });
      }
      return updateJob(this.db.db, jobId, { status: 'cancelled', stage: '已取消', error: '已取消合成。' });
    }
    this.#controllers.get(jobId)?.abort();
    return getJob(this.db.db, jobId);
  }

  async #run(id, jobId, shots, cards, subs, inputs, tracks) {
    const deadline = AbortSignal.timeout(180_000);
    const controller = new AbortController();
    this.#controllers.set(jobId, controller);
    const signal = AbortSignal.any([this.#lifetime.signal, deadline, controller.signal]);
    const final = path.join(this.dir, id + '.mp4');
    let dir, moved = false;
    try {
      // Do not process a job if the caller's outer transaction rolled back or it was cancelled while queued.
      if (!this.db.getDownload(id)) return;
      if (getJob(this.db.db, jobId)?.status === 'cancelled') return;
      this.#ready();
      this.db.updateDownload(id, { status: 'running' });
      this.#progress(jobId, { status: 'running', progress: 2, stage: '检查素材' });
      await mkdir(this.dir, { recursive: true });
      dir = await mkdtemp(path.join(this.dir, '.creator-'));
      for (const source of inputs.values()) await probe(source.path, source.mime, signal);
      this.#progress(jobId, { progress: 5, stage: '合成画面' });
      for (const [i, shot] of shots.entries()) {
        await renderShot(dir, i, shot, cards[i], inputs.get(shot.materialId), subs?.[i] ?? null, signal);
        this.#progress(jobId, { progress: 5 + Math.round(80 * (i + 1) / shots.length), stage: `合成第 ${i + 1}/${shots.length} 镜` });
      }
      this.#progress(jobId, { progress: 90, stage: '合成音轨与成片' });
      const audioTracks = tracks.map(track => ({ ...inputs.get(track.id), volume: track.volume }));
      const file = await assemble(dir, shots, audioTracks, signal);
      this.#progress(jobId, { progress: 97, stage: '校验成片' });
      const bytes = (await stat(file)).size;
      const sha256 = await fingerprint(file);
      await rename(file, final);
      moved = true;
      this.#ready();
      this.db.updateDownload(id, { status: 'completed', file_path: final, bytes, sha256 });
      this.#progress(jobId, { status: 'completed', progress: 100, stage: '已完成' });
    } catch (error) {
      if (moved) await rm(final, { force: true }).catch(() => {});
      const cancelled = this.#cancelled.has(jobId);
      const message = cancelled ? '已取消合成。'
        : deadline.aborted ? '合成超过 3 分钟，请缩短片长或更换素材后重试。'
        : signal.aborted ? '合成已中断，请重新生成。'
        : error.status ? error.message : '合成失败，请检查本机磁盘空间或更换素材后重试。';
      this.db.updateDownload(id, { status: 'failed', error: message });
      if (cancelled) this.#progress(jobId, { status: 'cancelled', stage: '已取消', error: message });
      else this.#progress(jobId, { status: 'failed', stage: '失败', error: message });
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      this.#controllers.delete(jobId);
    }
  }

  async idle() { await this.#queue; }

  async stop() {
    this.#lifetime.abort();
    await Promise.allSettled([this.idle(), ...this.#imports]);
  }
}
