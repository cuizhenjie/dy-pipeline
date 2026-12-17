import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { identifyWorkLink, parseWorkLinks } from './linkParser.mjs';
import { isVideoMaterial, materialAvailable } from './materialLibrary.mjs';
import { analyzeVideo, buildCloneProject, exportBreakdownMarkdown } from './videoBreakdown.mjs';

const problem = (message, status, code) => Object.assign(new Error(message), { status, code });
const activeStates = "('queued','downloading','analyzing')";
const fields = 'id, work_id AS workId, download_id AS downloadId, source_url AS sourceUrl, title, status, created_at AS createdAt, error, use_vision AS useVision, frame_count AS frameCount';
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function parseJsonObject(text) {
  if (typeof text !== 'string' || !text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class BreakdownJobs {
  constructor({ db, config, downloads, analyze = analyzeVideo, readSession, parseWorkLinks: resolveLinks = parseWorkLinks }) {
    this.store = db;
    this.db = db.db;
    this.config = config;
    this.downloads = downloads;
    this.analyze = analyze;
    this.readSession = readSession;
    this.resolveLinks = resolveLinks;
    this.queue = Promise.resolve();
    this.closed = new AbortController();
    this.pendingFailureWrites = new Map();
  }

  flushFailureWrites() {
    for (const [id, message] of this.pendingFailureWrites) {
      try {
        this.db.prepare("UPDATE video_breakdowns SET status='failed',error=? WHERE id=?").run(message, id);
        this.pendingFailureWrites.delete(id);
      } catch (cause) {
        console.warn('[breakdowns] 无法保存拆解失败状态', id, cause.code);
        throw problem('本地数据库暂时不可写，恢复后请重试。', 503, 'breakdown_storage_unavailable');
      }
    }
  }

  formatViralSummary(row) {
    const useVision = Boolean(row.useVision);
    return {
      id: row.id,
      workId: row.workId ?? null,
      downloadId: row.downloadId ?? null,
      sourceUrl: row.sourceUrl ?? null,
      title: row.title,
      status: row.status,
      createdAt: row.createdAt,
      error: row.error ?? null,
      useVision,
      frameCount: row.frameCount ?? null,
      recordType: 'ai_viral',
      method: useVision ? 'ai_vision' : 'video_local',
    };
  }

  formatHookSummary(row) {
    const payload = parseJsonObject(row.payload);
    return {
      id: row.id,
      workId: row.workId ?? null,
      downloadId: null,
      sourceUrl: null,
      title: row.title,
      status: 'completed',
      createdAt: row.createdAt,
      error: null,
      useVision: false,
      frameCount: null,
      recordType: 'hook',
      method: 'hook_lab',
      complianceStatus: row.complianceStatus || 'clean',
      hookType: payload.hookBreakdown?.hookType || null,
      author: payload.workSummary?.author || null,
      rewriteCount: Array.isArray(payload.rewriteHooks) ? payload.rewriteHooks.length : 0,
    };
  }

  list(limit, offset, filters = {}) {
    const type = ['all', 'ai_viral', 'hook'].includes(filters.type) ? filters.type : 'ai_viral';
    const workId = filters.workId ? String(filters.workId) : null;
    const downloadId = filters.downloadId ? String(filters.downloadId) : null;

    const viralSql = [];
    const viralValues = [];
    if (downloadId && workId) {
      viralSql.push('(download_id=? OR work_id=?)');
      viralValues.push(downloadId, workId);
    } else if (downloadId) {
      viralSql.push('download_id=?');
      viralValues.push(downloadId);
    } else if (workId) {
      viralSql.push('work_id=?');
      viralValues.push(workId);
    }
    const viralWhere = viralSql.length ? `WHERE ${viralSql.join(' AND ')}` : '';

    const effectiveHookWorkId = workId || (downloadId ? (this.downloads.get(downloadId)?.work_id ?? null) : null);
    const hookImpossible = Boolean(downloadId && !effectiveHookWorkId);
    const hookSql = ["kind='hook_lab'"];
    const hookValues = [];
    if (hookImpossible) {
      hookSql.push('1=0');
    } else if (effectiveHookWorkId) {
      hookSql.push('work_id=?');
      hookValues.push(effectiveHookWorkId);
    }
    const hookWhere = `WHERE ${hookSql.join(' AND ')}`;

    const viralTotal = this.db.prepare(`SELECT COUNT(*) AS n FROM video_breakdowns ${viralWhere}`).get(...viralValues).n;
    const hookTotal = this.db.prepare(`SELECT COUNT(*) AS n FROM ai_blueprints ${hookWhere}`).get(...hookValues).n;
    const counts = { all: viralTotal + hookTotal, ai_viral: viralTotal, hook: hookTotal };

    if (type === 'hook') {
      const rows = this.db.prepare(`SELECT blueprint_id AS id, work_id AS workId, title, created_at AS createdAt, compliance_status AS complianceStatus, payload FROM ai_blueprints ${hookWhere} ORDER BY created_at DESC, blueprint_id DESC LIMIT ? OFFSET ?`).all(...hookValues, limit, offset);
      return { items: rows.map(row => this.formatHookSummary(row)), total: hookTotal, counts };
    }

    if (type === 'all') {
      const rows = this.db.prepare(`
        SELECT 'ai_viral' AS recordType, id, work_id AS workId, download_id AS downloadId, source_url AS sourceUrl, title, status, created_at AS createdAt, error, use_vision AS useVision, frame_count AS frameCount, NULL AS complianceStatus, NULL AS payload
        FROM video_breakdowns ${viralWhere}
        UNION ALL
        SELECT 'hook' AS recordType, blueprint_id AS id, work_id AS workId, NULL AS downloadId, NULL AS sourceUrl, title, 'completed' AS status, created_at AS createdAt, NULL AS error, 0 AS useVision, NULL AS frameCount, compliance_status AS complianceStatus, payload
        FROM ai_blueprints ${hookWhere}
        ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?
      `).all(...viralValues, ...hookValues, limit, offset);
      return {
        items: rows.map(row => (row.recordType === 'hook' ? this.formatHookSummary(row) : this.formatViralSummary(row))),
        total: counts.all,
        counts,
      };
    }

    const rows = this.db.prepare(`SELECT ${fields} FROM video_breakdowns ${viralWhere} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...viralValues, limit, offset);
    return { items: rows.map(row => this.formatViralSummary(row)), total: viralTotal, counts };
  }

  get(id) {
    const row = this.db.prepare(`SELECT ${fields},report,clone FROM video_breakdowns WHERE id=?`).get(id);
    if (!row) throw problem('未找到这份拆解。', 404, 'breakdown_not_found');
    const useVision = Boolean(row.useVision);
    return {
      ...row,
      useVision,
      frameCount: row.frameCount ?? null,
      recordType: 'ai_viral',
      method: useVision ? 'ai_vision' : 'video_local',
      report: JSON.parse(row.report),
      clone: this.publicClone(JSON.parse(row.clone)),
    };
  }

  publicClone(clone) {
    if (!clone) return null;
    const { timelineXml, ...summary } = clone;
    return summary;
  }

  async submit({ url, downloadId, useVision = false }, { llm } = {}) {
    if (this.closed.signal.aborted) throw problem('拆解服务正在关闭，请稍后重试。', 503, 'service_stopping');
    this.flushFailureWrites();
    if ((url !== undefined) === (downloadId !== undefined) || typeof useVision !== 'boolean') {
      throw problem('请选择一条本地素材或填写一个抖音作品链接。', 400, 'invalid_breakdown_source');
    }
    const activeLlm = llm ?? this.config.llm;
    if (useVision && !activeLlm?.enabled) throw problem('未检测到可用的 DSH 全局大模型配置，请先在 DSH 设置 → 模型 中配置支持图片的模型。', 409, 'vision_unconfigured');
    if (useVision && activeLlm.source === 'dsh' && activeLlm.supportsVision === false) {
      throw problem('当前 DSH 全局模型不支持图片输入，请在 DSH 设置 → 模型 中切换支持图片的模型。', 409, 'vision_unconfigured');
    }
    let workId, sourceUrl, row;
    if (downloadId !== undefined) {
      if (typeof downloadId !== 'string' || !idPattern.test(downloadId)) throw problem('素材 ID 无效。', 400, 'invalid_material');
      row = this.downloads.get(downloadId);
      if (!row) throw problem('找不到此素材。', 404, 'download_not_found');
      if (!materialAvailable(row)) throw problem('素材未下载完成或文件已移走，请重新下载。', 409, 'download_file_unavailable');
      if (!isVideoMaterial(row)) throw problem('逐镜头拆解需要视频素材。', 415, 'video_required');
      workId = row.work_id;
      sourceUrl = row.source_url;
    } else {
      if (typeof url !== 'string' || !url.trim() || url.length > 4096) throw problem('请输入有效的抖音作品链接。', 400, 'invalid_url');
      let target;
      try { target = identifyWorkLink(url); }
      catch (cause) { throw problem(cause.message, 400, 'invalid_url'); }
      sourceUrl = target.url;
      workId = target.id;
      row = this.findMaterial(workId, sourceUrl);
      workId ??= row?.work_id;
    }
    const materialId = row?.download_id ?? null;
    // Both entry points bind a known download before checking the queue. Distinct local files may have the same work ID.
    const target = materialId ? 'download_id=?' : '(work_id=? OR source_url=?)';
    const keys = materialId ? [materialId] : [workId ?? null, sourceUrl];
    const active = this.db.prepare(`SELECT id FROM video_breakdowns WHERE status IN ${activeStates}
      AND use_vision=? AND ${target} LIMIT 1`).get(Number(useVision), ...keys);
    if (active) return this.get(active.id);
    const id = randomUUID(), title = this.titleFor(workId, row);
    this.db.prepare(`INSERT INTO video_breakdowns(id,work_id,source_url,download_id,title,status,created_at,use_vision)
      VALUES(?,?,?,?,?,'queued',?,?)`).run(id, workId ?? null, sourceUrl, materialId, title, new Date().toISOString(), Number(useVision));
    const model = useVision ? structuredClone(activeLlm) : undefined;
    this.queue = this.queue.then(() => this.run(id, row, model)).catch(async cause => {
      // Each job owns its own output directory; a failed analysis has no published frames.
      if (this.config.dataDir) {
        await rm(this.workDir(id), { recursive: true, force: true }).catch(cleanup => console.warn('[breakdowns] 无法清理未完成的镜头文件', id, cleanup.code));
      }
      if (!this.closed.signal.aborted) {
        this.pendingFailureWrites.set(id, String(cause.message || cause).slice(0, 800));
        try { this.flushFailureWrites(); } catch { /* Retain the pending update until writes recover. */ }
      }
    });
    return this.get(id);
  }

  findMaterial(workId, sourceUrl) {
    const candidates = this.db.prepare(`SELECT * FROM media_downloads WHERE (work_id=? OR source_url=? OR source_url=?)
      AND status IN ('completed','queued','running') ORDER BY created_at DESC,download_id DESC`)
      .all(workId ?? null, sourceUrl, workId ? 'https://www.douyin.com/video/' + workId : null);
    return candidates.find(row => isVideoMaterial(row) && materialAvailable(row))
      ?? candidates.find(row => row.status === 'queued' || row.status === 'running');
  }

  titleFor(workId, material) {
    return (workId && this.store.getWork(workId)?.caption) || material?.file_name || (workId ? '抖音作品 ' + workId : '抖音分享链接');
  }

  assertOnlineAllowed() {
    this.closed.signal.throwIfAborted();
    if (this.store.isDouyinSignedOut()) throw problem('工作台已退出抖音，请先登录。', 409, 'douyin_signed_out');
  }

  async requireSession() {
    this.assertOnlineAllowed();
    const session = await this.readSession?.();
    this.assertOnlineAllowed();
    if (session?.state !== 'connected') throw problem(session?.message || '请先在工作台登录抖音。', 409, 'douyin_login_required');
  }

  async run(id, material, model) {
    const signal = this.closed.signal;
    signal.throwIfAborted();
    const job = this.get(id);
    let { workId } = job;
    material ??= this.findMaterial(workId, job.sourceUrl);
    if (!material && !workId) {
      await this.requireSession();
      const { entries } = await this.resolveLinks([job.sourceUrl], { beforeRequest: () => this.requireSession(), signal });
      this.assertOnlineAllowed();
      if (!entries[0]?.id) throw new Error(entries[0]?.reason || '无法解析该抖音作品链接。');
      workId = entries[0].id;
      material = this.findMaterial(workId, job.sourceUrl);
      this.db.prepare('UPDATE video_breakdowns SET work_id=?,title=? WHERE id=?').run(workId, this.titleFor(workId, material), id);
    }
    if (!material) {
      await this.requireSession();
      material = await this.downloads.enqueue({ workId, channel: 'ddr' });
    }
    signal.throwIfAborted();
    this.db.prepare("UPDATE video_breakdowns SET download_id=?,status='downloading' WHERE id=?").run(material.download_id, id);
    if (material.status !== 'completed') material = await this.downloads.waitFor(material.download_id);
    signal.throwIfAborted();
    if (!materialAvailable(material)) throw new Error(material?.error || '下载未完成或源文件已移走。');
    if (!isVideoMaterial(material)) throw new Error('该链接返回的素材并非视频，无法逐镜头拆解。');
    const workDir = this.workDir(id);
    await mkdir(workDir, { recursive: true });
    signal.throwIfAborted();
    const title = this.titleFor(workId, material);
    this.db.prepare("UPDATE video_breakdowns SET title=?,status='analyzing' WHERE id=?").run(title, id);
    const report = await this.analyze({ filePath: material.file_path, workDir, title, sourceUrl: job.sourceUrl,
      downloadId: material.download_id, llm: model, signal });
    signal.throwIfAborted();
    this.db.prepare("UPDATE video_breakdowns SET status='completed', report=?,frame_count=? WHERE id=?").run(JSON.stringify(report), report.shots.length, id);
  }

  workDir(id) {
    return path.join(this.config.dataDir, 'breakdowns', id);
  }

  ready(id) {
    const job = this.get(id);
    if (job.status !== 'completed' || !job.report) throw problem('请等待拆解完成后再导出。', 409, 'breakdown_unavailable');
    return job;
  }

  frame(id, name) {
    const match = /^frame-(\d{3})\.jpg$/.exec(name);
    const index = match ? Number(match[1]) : 0;
    const row = index && this.db.prepare("SELECT coalesce(frame_count,json_array_length(report,'$.shots')) AS count FROM video_breakdowns WHERE id=? AND status='completed'").get(id);
    if (!row || index > row.count) throw problem('未找到这一镜头的关键帧。', 404, 'unknown_frame');
    return { path: path.join(this.workDir(id), name), mime: 'image/jpeg', filename: name, inline: true };
  }

  async clone(id, { title, brief }) {
    const job = this.ready(id), material = this.downloads.get(job.downloadId);
    if (!materialAvailable(material)) throw problem('克隆工程需要引用源视频，请先恢复本地素材。', 409, 'download_file_unavailable');
    const clone = await buildCloneProject(job.report, { title, brief, filePath: material.file_path });
    this.db.prepare('UPDATE video_breakdowns SET clone=? WHERE id=?').run(JSON.stringify(clone), id);
    return this.publicClone(clone);
  }

  export(id, name) {
    if (name === 'VIDEO.md') {
      const { report } = this.ready(id);
      // A downloaded report lives outside the task directory; keep its local evidence links usable.
      return exportBreakdownMarkdown({ ...report, shots: report.shots.map(shot => ({
        ...shot, frame: pathToFileURL(path.join(this.workDir(id), shot.frame)).href,
      })) });
    }
    const row = this.db.prepare('SELECT clone FROM video_breakdowns WHERE id=?').get(id);
    if (!row?.clone) throw problem('请先生成克隆剪辑工程。', 404, 'clone_not_found');
    return JSON.parse(row.clone).timelineXml;
  }

  stop() {
    this.closed.abort();
    return this.queue;
  }
}
