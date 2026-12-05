import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseWorkLinks } from './linkParser.mjs';

const ALLOWED_MEDIA_HOSTS = [
  'douyinvod.com',
  'zjcdn.com',
  'ibytedtos.com',
  'byteimg.com',
  'snssdk.com',
  'video-web-cn.douyin.com',
  'douyinpic.com',
  'douyinstatic.com',
];

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function isHostAllowed(hostname, allowLoopback = false) {
  const host = String(hostname || '').toLowerCase();
  if (allowLoopback && ['127.0.0.1', 'localhost'].includes(host)) return true;
  return ALLOWED_MEDIA_HOSTS.some(suffix => host === suffix || host.endsWith(`.${suffix}`));
}

function safeExtFrom(contentType, fallbackUrl = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('zip')) return '.zip';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('mp4') || ct.includes('video')) return '.mp4';
  if (/\.zip(\?|$)/iu.test(fallbackUrl)) return '.zip';
  if (/\.jpe?g(\?|$)/iu.test(fallbackUrl)) return '.jpg';
  return '.mp4';
}

function mimeFromExt(ext) {
  return {
    '.mp4': 'video/mp4',
    '.zip': 'application/zip',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }[ext.toLowerCase()] || 'application/octet-stream';
}

export class DownloadService {
  constructor({ db, config, collector = null, redfox = null, fetchImpl = fetch, allowLoopbackMediaForTest = false } = {}) {
    this.db = db;
    this.config = config;
    this.collector = collector;
    this.redfox = redfox;
    this.fetchImpl = fetchImpl;
    this.allowLoopbackMediaForTest = allowLoopbackMediaForTest;
    this.dir = config?.dataDir ? path.join(config.dataDir, 'downloads') : null;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    this.queue = Promise.resolve();
    this.ddrToken = null;
  }

  async #ddrPair() {
    if (this.ddrToken) return this.ddrToken;
    const base = this.config.collector.baseUrl;
    const challengeRes = await this.fetchImpl(new URL('/v1/pairing-code', base), { signal: AbortSignal.timeout(10_000) });
    const challenge = await challengeRes.json();
    if (!challengeRes.ok || !challenge?.code) throw new Error('DDR 采集器配对码获取失败');
    const pairRes = await this.fetchImpl(new URL('/v1/pair', base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: challenge.code }),
      signal: AbortSignal.timeout(10_000),
    });
    const paired = await pairRes.json();
    if (!pairRes.ok || !paired?.token) throw new Error('DDR 采集器配对失败');
    this.ddrToken = paired.token;
    return this.ddrToken;
  }

  async #ddrRequest(method, route, body) {
    const base = this.config.collector.baseUrl;
    let token = await this.#ddrPair();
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

  async #saveResponseStream(response, targetBaseName, fallbackUrl = '') {
    if (!this.dir) {
      this.dir = path.join(tmpdir(), 'douyin-pipeline-downloads');
    }
    mkdirSync(this.dir, { recursive: true });
    const contentType = response.headers.get('content-type') || 'video/mp4';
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
      await pipeline(response.body, meter, createWriteStream(tempPath));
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
      throw new Error(startPayload?.message || `DDR 创建下载任务失败（HTTP ${startRes.status}）`);
    }
    const jobId = startPayload.job.id;
    const deadline = Date.now() + 180_000;
    let job = startPayload.job;
    while (Date.now() < deadline) {
      if (job.status === 'complete') break;
      if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'error') {
        throw new Error(job.error || job.message || `DDR 下载失败（${job.status}）`);
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      const pollRes = await this.#ddrRequest('GET', `/v1/downloads/${encodeURIComponent(jobId)}`);
      const pollPayload = await pollRes.json().catch(() => ({}));
      job = pollPayload?.job ?? pollPayload;
      if (!pollRes.ok) throw new Error(pollPayload?.message || 'DDR 下载状态查询失败');
    }
    if (job?.status !== 'complete') throw new Error('DDR 下载超时（超过 180 秒）');

    const fileRes = await this.#ddrRequest('GET', `/v1/downloads/${encodeURIComponent(jobId)}/file?index=0`);
    if (!fileRes.ok || !fileRes.body) throw new Error(`读取 DDR 下载文件失败（HTTP ${fileRes.status}）`);
    const baseName = `${record.work_id || 'media'}-${record.download_id.slice(0, 8)}`;
    return this.#saveResponseStream(fileRes, baseName, record.source_url);
  }

  async #downloadViaRedfox(record) {
    const parsed = await this.redfox.parseVideoDownload(record.source_url);
    const mediaUrl = parsed.urls[0];
    const target = new URL(mediaUrl);
    if (!['https:', ...(this.allowLoopbackMediaForTest ? ['http:'] : [])].includes(target.protocol)
      || !isHostAllowed(target.hostname, this.allowLoopbackMediaForTest)
      || target.username || target.password) {
      throw new Error('RedFox 返回的媒体地址不在允许的抖音 CDN 域名白名单内');
    }
    const res = await this.fetchImpl(target.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok || !res.body) throw new Error(`下载 RedFox 媒体失败（HTTP ${res.status}）`);
    const baseName = `${record.work_id || 'media'}-${record.download_id.slice(0, 8)}`;
    return this.#saveResponseStream(res, baseName, mediaUrl);
  }

  async #process(downloadId) {
    const current = this.db.getDownload(downloadId);
    if (!current) return;
    this.db.updateDownload(downloadId, { status: 'running', error: null });
    try {
      let result;
      let usedChannel = current.channel;
      if (current.channel === 'ddr') {
        if (!(await this.#ddrHealthy())) throw new Error('本机 DDR 采集器未连接，请先启动并登录 DouyinDataReview');
        result = await this.#downloadViaDdr(current);
      } else if (current.channel === 'redfox') {
        if (!this.redfox?.isConfigured()) throw new Error('未配置 RedFox API Key，无法使用 RedFox 下载通道');
        result = await this.#downloadViaRedfox(current);
      } else {
        if (await this.#ddrHealthy()) {
          usedChannel = 'ddr';
          result = await this.#downloadViaDdr(current);
        } else if (this.redfox?.isConfigured()) {
          usedChannel = 'redfox';
          result = await this.#downloadViaRedfox(current);
        } else {
          throw new Error('本机 DDR 采集器未连接且未配置 RedFox 免登录密钥，请先启动 DouyinDataReview 或配置 REDFOX_API_KEY');
        }
      }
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

  async enqueue({ workId = null, url = null, channel = 'auto' } = {}) {
    if (!['auto', 'ddr', 'redfox'].includes(channel)) {
      throw Object.assign(new Error('channel 仅支持 auto / ddr / redfox'), { status: 400, code: 'invalid_channel' });
    }
    let resolvedWorkId = workId ? String(workId).trim() : null;
    let sourceUrl = url ? String(url).trim() : '';

    if (resolvedWorkId) {
      if (!/^\d{5,30}$/u.test(resolvedWorkId)) {
        throw Object.assign(new Error('workId 必须是有效数字作品 ID'), { status: 400, code: 'invalid_work_id' });
      }
      const work = this.db.getWork(resolvedWorkId);
      sourceUrl = sourceUrl || work?.url || `https://www.douyin.com/video/${resolvedWorkId}`;
    } else if (sourceUrl) {
      const parsed = await parseWorkLinks([sourceUrl]);
      const entry = parsed.entries[0];
      if (!entry || entry.reason) {
        throw Object.assign(new Error(entry?.reason || '仅支持有效的抖音公开作品链接'), { status: 400, code: 'invalid_url' });
      }
      resolvedWorkId = entry.id;
      sourceUrl = `https://www.douyin.com/video/${resolvedWorkId}`;
    } else {
      throw Object.assign(new Error('请提供 workId 或抖音作品链接 url'), { status: 400, code: 'missing_download_target' });
    }

    const row = this.db.insertDownload({
      work_id: resolvedWorkId,
      source_url: sourceUrl,
      channel,
      status: 'queued',
    });

    const job = this.queue.catch(() => {}).then(() => this.#process(row.download_id));
    this.queue = job.catch(() => {});
    return row;
  }

  async idle() {
    await this.queue;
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
    const result = this.db.deleteDownloadRow(id);
    if (!result.deleted) throw Object.assign(new Error('下载记录不存在'), { status: 404, code: 'download_not_found' });
    if (result.row?.file_path) {
      await rm(result.row.file_path, { force: true }).catch(() => {});
    }
    return { ok: true, deleted: id };
  }
}
