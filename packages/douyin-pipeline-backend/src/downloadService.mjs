import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { identifyWorkLink, parseWorkLinks } from './linkParser.mjs';

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function safeExtFrom(contentType, fallbackUrl = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('audio/mp4') || ct.includes('audio/x-m4a')) return '.m4a';
  if (ct.includes('audio/mpeg')) return '.mp3';
  if (ct.includes('zip')) return '.zip';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('mp4') || ct.includes('video')) return '.mp4';
  if (/\.zip(\?|$)/iu.test(fallbackUrl)) return '.zip';
  if (/\.m4a(\?|$)/iu.test(fallbackUrl)) return '.m4a';
  if (/\.jpe?g(\?|$)/iu.test(fallbackUrl)) return '.jpg';
  return '.mp4';
}

function mimeFromExt(ext) {
  return {
    '.mp4': 'video/mp4',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.zip': 'application/zip',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }[ext.toLowerCase()] || 'application/octet-stream';
}

export class DownloadService {
  constructor({ db, config, collector = null, fetchImpl = fetch } = {}) {
    this.db = db;
    this.config = config;
    this.collector = collector;
    this.fetchImpl = fetchImpl;
    this.dir = config?.dataDir ? path.join(config.dataDir, 'downloads') : null;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    this.queue = Promise.resolve();
    this.ddrToken = null;
    this.active = new Map();
  }

  async #ddrPair() {
    this.#checkSession();
    if (this.ddrToken) return this.ddrToken;
    const base = this.collector?.selectedUrl ?? this.config.collector.baseUrl;
    const challengeRes = await this.fetchImpl(new URL('/v1/pairing-code', base), { signal: AbortSignal.timeout(10_000) });
    const challenge = await challengeRes.json();
    if (!challengeRes.ok || !challenge?.code) throw new Error('采集助手配对码获取失败');
    const pairRes = await this.fetchImpl(new URL('/v1/pair', base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: challenge.code }),
      signal: AbortSignal.timeout(10_000),
    });
    const paired = await pairRes.json();
    if (!pairRes.ok || !paired?.token) throw new Error('采集助手配对失败');
    this.ddrToken = paired.token;
    return this.ddrToken;
  }

  async #ddrRequest(method, route, body) {
    this.#checkSession();
    const base = this.collector?.selectedUrl ?? this.config.collector.baseUrl;
    if (base !== this.ddrOrigin) { this.ddrOrigin = base; this.ddrToken = null; }
    let token = await this.#ddrPair();
    this.#checkSession();
    let res = await this.fetchImpl(new URL(route, base), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 401) {
      this.ddrToken = null;
      token = await this.#ddrPair();
      this.#checkSession();
      res = await this.fetchImpl(new URL(route, base), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    }
    return res;
  }

  async #ddrHealthy() {
    if (!this.collector) return false;
    try {
      await this.collector.health();
      return true;
    } catch {
      return false;
    }
  }

  async #saveResponseStream(response, targetBaseName, fallbackUrl = '', signal) {
    if (!this.dir) {
      this.dir = path.join(tmpdir(), 'douyin-pipeline-downloads');
    }
    mkdirSync(this.dir, { recursive: true });
    const contentType = response.headers.get('content-type') || '';
    const ext = safeExtFrom(contentType, fallbackUrl);
    const fileName = `${targetBaseName}${ext}`;
    const finalPath = path.join(this.dir, fileName);
    const tempPath = `${finalPath}.part`;
    const hash = createHash('sha256');
    let bytes = 0;

    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_DOWNLOAD_BYTES) {
          callback(new Error('媒体文件超过 512 MiB 安全上限'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(response.body, meter, createWriteStream(tempPath), { signal });
      if (!bytes) throw new Error('采集助手返回了空文件');
      const length = response.headers.get('content-length');
      if (!response.headers.get('content-encoding') && length !== null && Number(length) !== bytes) throw new Error('下载文件不完整');
      await rename(tempPath, finalPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    return {
      filePath: finalPath,
      fileName,
      mimeType: mimeFromExt(ext),
      bytes,
      sha256: hash.digest('hex'),
    };
  }

  async #downloadViaDdr(record) {
    const startRes = await this.#ddrRequest('POST', '/v1/downloads', {
      url: record.source_url,
      quality: 'auto',
      mode: 'combined',
      keepExplore: true,
    });
    const startPayload = await startRes.json().catch(() => ({}));
    if (!startRes.ok || !startPayload?.job?.id) {
      throw new Error(startPayload?.message || `采集助手创建下载任务失败（HTTP ${startRes.status}）`);
    }
    const jobId = startPayload.job.id;
    const deadline = Date.now() + 180_000;
    let job = startPayload.job;
    while (Date.now() < deadline) {
      if (job.status === 'complete') break;
      if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'error') {
        throw new Error(job.error || job.message || `采集助手下载失败（${job.status}）`);
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      const pollRes = await this.#ddrRequest('GET', `/v1/downloads/${encodeURIComponent(jobId)}`);
      const pollPayload = await pollRes.json().catch(() => ({}));
      job = pollPayload?.job ?? pollPayload;
      if (!pollRes.ok) throw new Error(pollPayload?.message || '采集助手下载状态查询失败');
    }
    if (job?.status !== 'complete') throw new Error('采集助手下载超时（超过 180 秒）');

    const fileRes = await this.#ddrRequest('GET', `/v1/downloads/${encodeURIComponent(jobId)}/file?index=0`);
    if (!fileRes.ok || !fileRes.body) throw new Error(`读取采集助手下载文件失败（HTTP ${fileRes.status}）`);
    const baseName = `${record.work_id || 'media'}-${record.download_id.slice(0, 8)}`;
    return this.#saveResponseStream(fileRes, baseName, record.source_url);
  }

  async #process(downloadId) {
    const current = this.db.getDownload(downloadId);
    if (!current) return;
    this.db.updateDownload(downloadId, { status: 'running', error: null });
    try {
      let result;
      // 只有采集助手一条下载通道：它能取无水印视频，也能配合采集拿到评论。
      const usedChannel = 'ddr';
      if (!(await this.#ddrHealthy())) throw new Error('本机采集助手未连接，请先启动采集助手并登录抖音');
      result = await this.#downloadViaDdr(current);
      this.db.updateDownload(downloadId, {
        channel: usedChannel,
        status: 'completed',
        file_path: result.filePath,
        file_name: result.fileName,
        mime_type: result.mimeType,
        bytes: result.bytes,
        sha256: result.sha256,
        error: null,
      });
    } catch (error) {
      this.db.updateDownload(downloadId, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Only ExploreWorkspaceBridge supplies this source. The browser never chooses
  // a collector URL, a local filename on disk, or another account's job.
  archiveCollectorJob(jobId, source) {
    this.#checkSession();
    source.signal.throwIfAborted();
    const workId = identifyWorkLink(source.sourceUrl).id;
    if (!workId || !source.owner || !source.fileNames.length) throw new Error('采集助手下载任务缺少归档信息');
    let schedule = false;
    const rows = this.db.transaction(() => {
      const existing = this.db.collectorDownloadFiles(source.owner, jobId);
      if (existing.length === source.fileNames.length &&
          (existing.some(row => ['queued', 'running'].includes(row.status)) ||
           existing.every(row => row.status === 'completed' && row.file_path && existsSync(row.file_path)))) return existing;
      schedule = true;
      return source.fileNames.map((name, index) => {
        const row = existing.find(item => item.file_index === index);
        if (row) return this.db.updateDownload(row.download_id, { status: 'queued', error: null });
        const fileName = path.win32.basename(name).replace(/[<>:"|?*\u0000-\u001f]/gu, '_').trim() || `素材-${index + 1}`;
        const added = this.db.insertDownload({ work_id: workId, source_url: source.sourceUrl, file_name: fileName, channel: 'ddr' });
        this.db.linkCollectorDownload(source.owner, jobId, index, added.download_id);
        return added;
      });
    });
    if (schedule) this.#schedule(rows.map(row => row.download_id), () => this.#archiveCollectorFiles(rows, source));
    return rows.map(({ download_id, file_name, mime_type, status }) => ({ download_id, file_name, mime_type, status }));
  }

  async #archiveCollectorFiles(rows, source) {
    const staged = new Map();
    try {
      this.db.transaction(() => rows.forEach(row => this.db.updateDownload(row.download_id, { status: 'running' })));
      for (const [index, row] of rows.entries()) {
        source.signal.throwIfAborted();
        this.#checkSession();
        if (row.file_path && existsSync(row.file_path)) continue;
        const response = await source.openFile(index);
        if (!response.ok || !response.body) throw new Error(`读取采集助手文件 ${index + 1} 失败（HTTP ${response.status}）`);
        const ext = path.extname(row.file_name).toLowerCase();
        const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (!['.mp4', '.m4a', '.zip'].includes(ext) || (type && type !== 'application/octet-stream' && type !== mimeFromExt(ext))) {
          await response.body.cancel().catch(() => {});
          throw new Error(`采集助手文件 ${index + 1} 的媒体类型与文件名不符`);
        }
        // Use an application-generated unique path; keep the collector's name for display and export.
        const file = await this.#saveResponseStream(response, randomUUID(), row.file_name, source.signal);
        staged.set(row.download_id, file);
      }
      source.signal.throwIfAborted();
      this.#checkSession();
      this.db.transaction(() => {
        for (const row of rows) {
          const file = staged.get(row.download_id);
          this.db.updateDownload(row.download_id, { status: 'completed', error: null,
            ...(file ? { file_path: file.filePath, bytes: file.bytes, mime_type: file.mimeType, sha256: file.sha256 } : {}) });
        }
      });
    } catch (error) {
      await Promise.allSettled([...staged.values()].map(file => rm(file.filePath, { force: true })));
      this.db.transaction(() => rows.forEach(row => this.db.updateDownload(row.download_id, {
        status: 'failed', error: error instanceof Error ? error.message : String(error),
      })));
    }
  }

  #schedule(ids, run) {
    const job = this.queue.then(run);
    for (const id of ids) this.active.set(id, job);
    this.queue = job.finally(() => {
      for (const id of ids) if (this.active.get(id) === job) this.active.delete(id);
    }).catch(() => {});
  }

  async enqueue({ workId = null, url = null } = {}) {
    this.#checkSession();
    let resolvedWorkId = workId ? String(workId).trim() : null;
    let sourceUrl = url ? String(url).trim() : '';

    if (resolvedWorkId) {
      if (!/^\d{5,30}$/u.test(resolvedWorkId)) {
        throw Object.assign(new Error('workId 必须是有效数字作品 ID'), { status: 400, code: 'invalid_work_id' });
      }
      const work = this.db.getWork(resolvedWorkId);
      sourceUrl = sourceUrl || work?.url || `https://www.douyin.com/video/${resolvedWorkId}`;
    } else if (sourceUrl) {
      const parsed = await parseWorkLinks([sourceUrl], { beforeRequest: () => this.#checkSession() });
      const entry = parsed.entries[0];
      if (!entry || entry.reason) {
        throw Object.assign(new Error(entry?.reason || '仅支持有效的抖音公开作品链接'), { status: 400, code: 'invalid_url' });
      }
      resolvedWorkId = entry.id;
      sourceUrl = `https://www.douyin.com/video/${resolvedWorkId}`;
    } else {
      throw Object.assign(new Error('请提供 workId 或抖音作品链接 url'), { status: 400, code: 'missing_download_target' });
    }

    this.#checkSession();

    // 一件作品在素材库里只留一条记录：排队/下载中直接复用，已归入（文件仍在）不再重复下载，
    // 上次失败的复用同一条重排，素材库不会堆同一作品的重复条目。
    const existing = this.db.latestDownloadByWork(resolvedWorkId);
    if (existing) {
      if (['queued', 'running'].includes(existing.status)) return existing;
      if (existing.status === 'completed' && existing.file_path && existsSync(existing.file_path)) return existing;
      // 上次失败，或上次已完成但本地文件已被删掉：复用同一条重排，不新建第二条记录，
      // 素材库里一件作品始终只有一条素材。
      const requeued = this.db.updateDownload(existing.download_id, {
        status: 'queued', error: null, file_path: null, bytes: null, sha256: null,
      });
      this.#schedule([requeued.download_id], () => this.#process(requeued.download_id));
      return requeued;
    }

    const row = this.db.insertDownload({
      work_id: resolvedWorkId,
      source_url: sourceUrl,
      channel: 'ddr',
      status: 'queued',
      // 入库时先按「视频」建档：抖音作品下载的是视频，素材库从排队那一刻就归到视频分类，
      // 下载完成后由真实文件的 mime 覆盖。
      file_name: `${resolvedWorkId}-抖音视频.mp4`,
      mime_type: 'video/mp4',
    });

    this.#schedule([row.download_id], () => this.#process(row.download_id));
    return row;
  }

  async waitFor(id) {
    await this.active.get(id);
    return this.get(id);
  }

  async idle() {
    await this.queue;
  }

  #checkSession() {
    if (this.db.isDouyinSignedOut()) throw Object.assign(new Error('工作台已退出抖音，请先登录。'), { status: 409, code: 'douyin_signed_out' });
  }

  list({ workId = null, limit = 50 } = {}) {
    return this.db.listDownloads({ workId, limit });
  }

  get(id) {
    return this.db.getDownload(id);
  }

  async openStream(id) {
    const row = this.db.getDownload(id);
    if (!row) throw Object.assign(new Error('下载记录不存在'), { status: 404, code: 'download_not_found' });
    if (row.status !== 'completed' || !row.file_path || !existsSync(row.file_path)) {
      throw Object.assign(new Error('媒体文件尚未完成或已被删除'), { status: 409, code: 'download_file_unavailable' });
    }
    const info = await stat(row.file_path);
    return {
      row,
      size: info.size,
      stream: createReadStream(row.file_path),
    };
  }

  async remove(id) {
    const row = this.get(id);
    if (row && ['queued','running'].includes(row.status)) {
      throw Object.assign(new Error('下载或归档完成后方可删除素材'), { status: 409, code: 'download_active' });
    }
    const result = this.db.deleteDownloadRow(id);
    if (!result.deleted) throw Object.assign(new Error('下载记录不存在'), { status: 404, code: 'download_not_found' });
    if (result.row?.file_path) {
      await rm(result.row.file_path, { force: true }).catch(() => {});
    }
    return { ok: true, deleted: id };
  }
}
