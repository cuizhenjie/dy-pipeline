import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { materialPage, downloadFile, serveFile } from './materialLibrary.mjs';
import { CreatorWorkspace } from './creatorWorkspace.mjs';
import { CreatorMedia } from './creatorMedia.mjs';
import { createProviderGateway } from './creatorProviders.mjs';
import { BreakdownJobs } from './breakdownJobs.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allWorks, createReport, deleteReport, getReport, listReports } from './reports.mjs';
import { ImportService } from './importService.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ExploreWorkspaceBridge } from './exploreWorkspace.mjs';
import { buildExploreHotTopics } from './exploreHotTopics.mjs';
import { DouyinSession } from './douyinSession.mjs';
import { BitableExchange } from './bitableExchange.mjs';
import { SoyoungService } from './soyoungService.mjs';
import { DownloadService } from './downloadService.mjs';
import { MedAiStudio } from './medAiStudio.mjs';
import { AssetLibrary } from './assetLibrary.mjs';
import { exportBlueprintHtml } from './studioExport.mjs';
import { createWorkbenchSettings } from './workbenchSettings.mjs';
import { buildAnalysis, comparisonPayload } from './workAnalysisService.mjs';
import { generateAnalysisComparison } from './studioLlm.mjs';

// 版本号取自项目 package.json，避免硬编码后忘改；读取失败按未知处理。
const pipelineVersion = (() => {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))?.version ?? '0.0.0';
  } catch { return '0.0.0'; }
})();

const fail = (message, status = 400, code = 'invalid_request') => Object.assign(new Error(message), { status, code });
const string = (value, name, max = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw fail(`${name} 需要1–${max}个字符`);
  return value.trim();
};
const object = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('body 需要 JSON 对象');
  return value;
};
const safeText = (value, limit) => (typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : '');
const emptyLlmState = () => ({ enabled: false, configured: false, source: 'dsh', provider: '', providerName: '', model: '', modelName: '', supportsVision: false, baseUrl: '', apiKey: '' });
function parseDshLlmHeader(raw) {
  if (raw.length > 8192) throw fail('DSH 模型上下文无效。', 400, 'invalid_dsh_llm_context');
  let parsed;
  try { parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { throw fail('DSH 模型上下文无效。', 400, 'invalid_dsh_llm_context'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.enabled !== 'boolean') {
    throw fail('DSH 模型上下文无效。', 400, 'invalid_dsh_llm_context');
  }
  const provider = safeText(parsed.provider, 120);
  const providerName = safeText(parsed.providerName, 200) || provider;
  const model = safeText(parsed.model, 200);
  const modelName = safeText(parsed.modelName, 200) || model;
  const supportsVision = Boolean(parsed.supportsVision);
  if (!parsed.enabled) return { ...emptyLlmState(), provider, providerName, model, modelName, supportsVision };
  const rawBaseUrl = safeText(parsed.baseUrl, 1024);
  let url;
  try { url = new URL(rawBaseUrl); } catch { throw fail('DSH 模型服务地址无效。', 400, 'invalid_dsh_llm_context'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw fail('DSH 模型服务地址仅允许本机环回 HTTP。', 400, 'invalid_dsh_llm_context');
  }
  if (!model) throw fail('DSH 模型上下文缺少模型名称。', 400, 'invalid_dsh_llm_context');
  if (typeof parsed.apiKey !== 'string' || parsed.apiKey.length > 4096 || /[\u0000-\u001f\u007f]/u.test(parsed.apiKey)) {
    throw fail('DSH 模型认证凭证格式无效。', 400, 'invalid_dsh_llm_context');
  }
  return {
    enabled: true,
    configured: true,
    source: 'dsh',
    provider,
    providerName,
    model,
    modelName,
    supportsVision,
    baseUrl: url.href.replace(/\/+$/, ''),
    apiKey: parsed.apiKey.trim(),
  };
}
function resolveRequestLlm(request, config) {
  const header = request.headers['x-dsh-llm'];
  if (Array.isArray(header)) throw fail('DSH 模型上下文无效。', 400, 'invalid_dsh_llm_context');
  if (typeof header === 'string' && header.trim()) return parseDshLlmHeader(header.trim());
  if (config.llm?.enabled && config.llm.baseUrl && config.llm.model) {
    return {
      ...config.llm,
      configured: true,
      source: config.llm.source || 'dsh',
      provider: config.llm.provider || '',
      providerName: config.llm.providerName || config.llm.provider || '',
      modelName: config.llm.modelName || config.llm.model || '',
      supportsVision: config.llm.supportsVision ?? true,
    };
  }
  return emptyLlmState();
}
function publicLlmView(llm) {
  const enabled = Boolean(llm?.enabled);
  const provider = llm?.provider || '';
  const model = llm?.model || '';
  return {
    enabled,
    configured: enabled,
    source: llm?.source || 'dsh',
    provider,
    providerName: llm?.providerName || provider,
    model,
    modelName: llm?.modelName || model,
    supportsVision: Boolean(llm?.supportsVision),
  };
}
const keys = (value, allowed) => {
  if (Object.keys(value).some(k => !allowed.includes(k))) throw fail('存在不支持的字段');
};
function integer(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  if (!/^\d+$/.test(String(value))) throw fail('分页参数必须是整数');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw fail(`参数必须在${min}–${max}之间`);
  return n;
}
function dateBoundary(value, end = false) {
  if (!value) return '';
  if (typeof value !== 'string') throw fail('日期必须是字符串');
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw fail('日期无效');
  let text = value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (!Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0, 10) !== text) throw fail('日期无效');
    text += end ? 'T23:59:59.999+08:00' : 'T00:00:00.000+08:00';
  } else if (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(text)) throw fail('日期需要YYYY-MM-DD或带时区的ISO时间');
  if (!Number.isFinite(Date.parse(text))) throw fail('日期无效');
  return new Date(text).toISOString();
}
export function queryFilters(input) {
  const source = input.source || 'all';
  if (!['all', 'internal', 'external'].includes(source)) throw fail('source 需要all/internal/external');
  const result = { source, since: dateBoundary(input.since), until: dateBoundary(input.until, true) };
  if (result.since && result.until && result.since > result.until) throw fail('开始时间不能晚于结束时间');
  if (input.sort && !['id', 'digg_desc', 'engagement_desc', 'published_desc'].includes(input.sort)) throw fail('sort 参数无效');
  if (input.sort) result.sort = input.sort;
  for (const key of ['keyword', 'account', 'author', 'url', 'caption']) if (input[key]) result[key] = string(input[key], key, 2048);
  return result;
}
export function toCsv(rows, columns) {
  const escape = value => {
    let text = value == null ? '' : Array.isArray(value) ? value.join('; ') : String(value);
    // Exported public content is data, never spreadsheet formula code.
    if (/^[\s]*[=+@-]/u.test(text)) text = "'" + text;
    return /[",\n\r]/u.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return '\ufeff' + [columns.map(c => escape(c.label)).join(','), ...rows.map(row => columns.map(c => escape(row[c.key])).join(','))].join('\r\n');
}
const workColumns = [
  ['aweme_id','作品ID'],['url','作品链接'],['douyin_id','抖音号'],['author_nickname','昵称'],['published_at','发布时间'],['caption','文案'],
  ['digg_count','点赞量'],['comment_count','评论量'],['collect_count','收藏量'],['share_count','分享量'],['sources','来源'],['keywords','命中关键词'],
  ['first_collected_at','首次采集时间'],['last_collected_at','最近更新'],['collection_status','采集状态'],['incomplete_flags','不完整说明'],
].map(([key, label]) => ({ key, label }));
const commentColumns = [
  ['platform_cid','平台评论ID'],['cid','本地记录ID'],['work_id','作品ID'],['parent_cid','父评论ID'],['root_comment_id','一级评论ID'],
  ['reply_to_comment_id','回复目标ID'],['reply_to_name','回复对象昵称'],['content','评论内容'],['published_at','评论时间'],['first_collected_at','首次采集时间'],['last_collected_at','最近采集时间'],
  ['author_nickname','评论者昵称'],['author_douyin_id','评论者抖音号'],['likes','评论点赞量'],
  ['collection_status','作品采集状态'],['incomplete_flags','作品不完整说明'],
].map(([key, label]) => ({ key, label }));
// 评论宽表导出列：作品级信息冗余展开 + 评论级明细 + 业务标注空列（对齐交付 Excel 字段）。
// workTags/workLevel/序号由导出分支计算注入 rows。
const commentExportColumns = [
  ['export_seq','序号'], ['采集轮次','采集轮次'], ['work_id','作品ID'], ['work_source','作品来源'],
  ['work_media_type_text','内容类型'], ['work_caption','作品发布文案'], ['work_tags','标签'],
  ['work_published_at','作品发布时间'], ['work_author_nickname','作者昵称'], ['work_douyin_id','作者抖音号'],
  ['work_digg_count','作品点赞量'], ['work_comment_count','作品评论量'], ['work_collect_count','作品收藏量'],
  ['work_share_count','作品分享量'], ['work_play_count','作品播放量'], ['work_url','作品链接'],
  ['comment_level','评论层级'], ['parent_cid','父评论ID'],
  ['platform_cid','评论ID'], ['author_nickname','评论人昵称'], ['author_douyin_id','评论人抖音号'],
  ['content','评论内容'], ['likes','评论点赞量'], ['published_at','评论时间'], ['first_collected_at','采集时间'],
  ['评论期望收益','评论期望收益'], ['直播链接','直播链接'], ['直播状态','直播状态'], ['性别','性别'],
  ['医美分类','医美分类'], ['医美评分','医美评分'], ['采意标签','采意标签'], ['认证状态','认证状态'], ['待人工核','待人工核'],
].map(([key, label]) => ({ key, label }));
const MEDIA_TYPE_TEXT = { image: '图文笔记', video: '视频' };
const workTagsOf = caption => (String(caption || '').match(/#[^#\s]+/g) || []).join(' ');
async function readJson(req, maxBytes=256*1024) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw fail('需要application/json', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw fail('请求正文过大', 413);
    chunks.push(chunk);
  }
  try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (error) {
    if (error.status) throw error;
    throw fail('JSON格式错误');
  }
}
export function startServer({ config, db, runner, bitableSync, bitableExchange, importService, soyoungService, downloadService, medAiStudio, breakdownAnalyzer, settings = createWorkbenchSettings(config), pay = null, log = console, buildId = null, startedAt = new Date().toISOString(), getSupervisor = null }) {
  const exchange=bitableExchange??new BitableExchange({config,db});
  const account = new DouyinSession({ runner, db, sourceHome: () => getSupervisor?.()?.launch?.reason === 'auto' ? getSupervisor().launch.cwd : config.collector?.ddrHome || process.env.PIPELINE_DDR_HOME });
  const explore = new ExploreWorkspaceBridge({ collector: runner.collector, session: account, config, db });
  const imports=importService??new ImportService({db,runner,bitable:exchange});
  const soyoung=soyoungService??new SoyoungService({db,runner,bitableSync});
  if(!soyoungService) soyoung.seedDefaults();
  const downloads=downloadService??new DownloadService({db,config,collector:runner?.collector});
  const breakdowns = new BreakdownJobs({ db, config, downloads, analyze: breakdownAnalyzer, readSession: () => account.status() });
  const media = new CreatorMedia({ db, config });
  const creator = new CreatorWorkspace({ db, media, breakdowns, providers: createProviderGateway(config) });
  const studio=medAiStudio??new MedAiStudio({db,soyoungService:soyoung,config});
  const library=new AssetLibrary({db});
  // supervisor 在 main.mjs 里晚于 server 创建，用 late-bound getter 取当前状态。
  const supervisorStatus = () => {
    const supervisor = getSupervisor?.();
    if (supervisor?.baseUrl && runner.collector?.selectedUrl && supervisor.baseUrl !== runner.collector.selectedUrl) {
      return { mode: 'external', restarts: 0, lastError: null, hint: null };
    }
    return supervisor?.status() ?? null;
  };
  let activeFileStreams = 0;
  async function transfer(request, response, file) {
    activeFileStreams++;
    try { await serveFile(request, response, file); }
    finally { activeFileStreams--; }
  }
  const server = createServer(async (request, response) => {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    try {
      const host = request.headers.host || '';
      const port = server.address()?.port ?? config.server.port;
      if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host)) throw fail('不允许的主机', 403, 'forbidden_host');
      if (request.headers.origin && request.headers.origin !== `http://${host}`) throw fail('不允许跨源请求', 403, 'forbidden_origin');
      if (request.headers['sec-fetch-site'] === 'cross-site') throw fail('不允许跨站请求', 403, 'forbidden_origin');
      const secret = config.server.apiToken || process.env.PIPELINE_API_TOKEN;
      if (secret) {
        const actual = Buffer.from(request.headers.authorization || '');
        const expected = Buffer.from(`Bearer ${secret}`);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw fail('管道认证失败', 401, 'unauthorized');
      }
      const url = new URL(request.url, `http://${host}`), pathname = url.pathname, method = request.method;
      const params = Object.fromEntries(url.searchParams);
      const csv = (rows, columns, filename) => send(200, toCsv(rows, columns), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
      const exploreMedia = pathname.match(/^\/explore\/v1\/downloads\/([a-f0-9-]{36})\/(file|stream)$/);
      if ((exploreMedia && method === 'GET') || (method === 'POST' && pathname === '/explore/request')) {
        const controller = new AbortController();
        response.once('close', () => { if (!response.writableEnded) controller.abort(); });
        if (!exploreMedia) return send(200, await explore.request(await readJson(request, 65536), controller.signal, { llm: resolveRequestLlm(request, config) }));
        const media = await explore.media(exploreMedia[1], exploreMedia[2], url.searchParams, { range: request.headers.range, signal: controller.signal });
        if (!media.ok) { await media.body?.cancel(); throw fail('媒体文件无法读取。', media.status, 'explore_media_failed'); }
        const type = media.headers.get('content-type') || '';
        response.writeHead(media.status, {
          'Content-Type': /^(?:video|audio|image)\/[a-z0-9.+-]+(?:;|$)/i.test(type) || type === 'application/zip' ? type : 'application/octet-stream',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
          ...Object.fromEntries(['content-length','content-range','accept-ranges','content-disposition'].filter(key => media.headers.has(key)).map(key => [key, media.headers.get(key)])),
        });
        if (media.body) await pipeline(Readable.fromWeb(media.body), response); else response.end();
        return;
      }
      if (method === 'GET' && pathname === '/explore/hot-topics') {
        const category = params.category || 'all';
        const refresh = params.refresh === '1' || params.refresh === 'true';
        const limit = integer(params.limit, 20, 1, 50);
        const controller = new AbortController();
        response.once('close', () => { if (!response.writableEnded) controller.abort(); });
        const liveHotTopics = await explore.readLiveHotTopics({ refresh, signal: controller.signal });
        return send(200, buildExploreHotTopics({ db, soyoung, category, limit, liveHotTopics }));
      }
      if (method === 'GET' && pathname === '/living-report/snapshot') {
        if (db.isDouyinSignedOut()) {
          return send(200, { state: 'disconnected', signedOut: true, message: '已退出本工作台，请先重新登录抖音查看持续报告。' });
        }
        if (typeof runner?.collector?.readLivingSnapshot !== 'function') {
          throw fail('当前采集器暂不支持读取持续报告。', 501, 'living_report_unsupported');
        }
        const controller = new AbortController();
        response.once('close', () => { if (!response.writableEnded) controller.abort(); });
        const { status, snapshot } = await runner.collector.readLivingSnapshot({ signal: controller.signal });
        return send(200, {
          state: 'ready',
          collectorState: status?.state || 'idle',
          account: status?.account || null,
          readPermissions: status?.readPermissions || null,
          counts: status?.counts || null,
          updatedAt: snapshot?.updatedAt || status?.updatedAt || null,
          snapshot,
        });
      }
      if (method === 'POST' && pathname === '/living-report/sync') {
        const body = await readJson(request, 4096);
        keys(body, ['mode', 'types']);
        const mode = body.mode ?? 'direct';
        if (!['direct', 'full', 'stop'].includes(mode)) throw fail('读取模式无效。', 400, 'invalid_sync_mode');
        const allowedTypes = new Set(['watch_history', 'liked_videos', 'favorite_videos']);
        if (body.types !== undefined && (!Array.isArray(body.types) || !body.types.length || body.types.some(item => !allowedTypes.has(item)))) {
          throw fail('读取分类无效。', 400, 'invalid_sync_types');
        }
        const sessionStatus = await account.status();
        if (sessionStatus.state !== 'connected') {
          throw fail(sessionStatus.message || '请先登录抖音并授权读取视频。', 409, sessionStatus.signedOut ? 'douyin_signed_out' : 'login_required');
        }
        if (typeof runner?.collector?.syncLivingRecords !== 'function') {
          throw fail('当前采集器暂不支持同步持续报告记录。', 501, 'living_report_unsupported');
        }
        const controller = new AbortController();
        response.once('close', () => { if (!response.writableEnded) controller.abort(); });
        return send(200, await runner.collector.syncLivingRecords({ mode, types: body.types, signal: controller.signal }));
      }
      const requestSignal = () => {
        const controller = new AbortController();
        response.once('close', () => { if (!response.writableEnded) controller.abort(); });
        return controller.signal;
      };
      if (method === 'GET' && pathname === '/creator') return send(200, creator.snapshot());
      if (method === 'GET' && pathname === '/creator/providers') return send(200, { image: creator.imageProvider() });
      if (method === 'GET' && pathname === '/creator/templates') return send(200, { templates: creator.listTemplates() });
      if (method === 'POST' && pathname === '/creator/templates') {
        return send(201, { template: creator.saveTemplate(await readJson(request, 16_384)) });
      }
      const templateRoute = pathname.match(/^\/creator\/templates\/([a-f0-9-]{36})(?:\/(use))?$/);
      if (templateRoute) {
        if (!templateRoute[2] && method === 'GET') return send(200, { template: creator.getTemplate(templateRoute[1]) });
        if (!templateRoute[2] && method === 'DELETE') return send(200, creator.removeTemplate(templateRoute[1]));
        if (templateRoute[2] === 'use' && method === 'POST') {
          return send(201, { project: creator.useTemplate(templateRoute[1], await readJson(request, 8192)) });
        }
        throw fail('此模板操作不支持该请求方法。', 405);
      }
      if (method === 'GET' && pathname === '/creator/jobs') {
        if (!params.projectId) throw fail('请提供项目 ID。');
        return send(200, { jobs: creator.jobs(params.projectId) });
      }
      const creatorJobRoute = pathname.match(/^\/creator\/jobs\/([a-f0-9-]{36})(?:\/(cancel))?$/);
      if (creatorJobRoute) {
        if (!creatorJobRoute[2] && method === 'GET') return send(200, { job: creator.job(creatorJobRoute[1]) });
        if (creatorJobRoute[2] === 'cancel' && method === 'POST') {
          keys(await readJson(request, 1024), []);
          return send(200, { job: creator.cancelJob(creatorJobRoute[1]) });
        }
        throw fail('此任务操作不支持该请求方法。', 405);
      }
      if (method === 'POST' && pathname === '/creator/archives/import') {
        const body = await readJson(request, 66 * 1024 * 1024);
        keys(body, ['base64', 'name']);
        return send(201, { project: await creator.importArchive(body) });
      }
      if (method === 'GET' && pathname === '/creator/trends') {
        if (params.refresh != null && !['0','1'].includes(params.refresh)) throw fail('刷新参数无效。');
        const trends = await explore.readLiveHotTopics({ refresh: params.refresh === '1', signal: requestSignal() });
        const readAt = trends.status === 'ok' ? explore.liveHotTopicsCache?.at : null;
        return send(200, { ...trends, updatedAt: readAt ? new Date(readAt).toISOString() : null });
      }
      if (method === 'POST' && pathname === '/creator/brand') {
        return send(200, { brand: creator.saveBrand(await readJson(request, 16_384)) });
      }
      if (method === 'POST' && pathname === '/creator/import') {
        const body = await readJson(request, 33 * 1024 * 1024);
        keys(body, ['name','base64','rights','tags']);
        return send(201, await media.importFile(body));
      }
      const metadata = pathname.match(/^\/creator\/media\/([a-f0-9-]{36})$/);
      if (method === 'PATCH' && metadata) {
        const body = await readJson(request, 8192);
        keys(body, ['rights','tags','metadataVersion']);
        return send(200, media.annotate(metadata[1], body));
      }
      if (method === 'POST' && pathname === '/creator/projects') {
        return send(201, { project: creator.create(await readJson(request, 16_384)) });
      }
      const projectRoute = pathname.match(/^\/creator\/projects\/([a-f0-9-]{36})(?:\/(adapt|rewrite|render|generate|subtitles|archive))?$/);
      if (projectRoute) {
        const [, id, action] = projectRoute;
        if (!action && method === 'GET') return send(200, { project: creator.get(id) });
        if (!action && method === 'DELETE') {
          if (url.searchParams.size !== 1 || !/^[1-9]\d*$/.test(params.revision) || !Number.isSafeInteger(Number(params.revision))) {
            throw fail('请提供有效的项目版本再删除。');
          }
          return send(200, creator.remove(id, Number(params.revision)));
        }
        if (!action && method === 'PATCH') return send(200, { project: creator.save(id, await readJson(request, 65_536)) });
        if (action === 'adapt' && method === 'POST') {
          return send(200, { project: creator.save(id, await readJson(request, 4096), true) });
        }
        if (action === 'rewrite' && method === 'POST') {
          const body = await readJson(request, 4096);
          return send(200, { shots: await creator.rewrite(id, body, resolveRequestLlm(request, config)) });
        }
        if (action === 'render' && method === 'POST') {
          const project = creator.render(id, await readJson(request, 16 * 1024 * 1024));
          return send(202, { project, job: project.output?.jobId ? creator.job(project.output.jobId) : null });
        }
        if (action === 'generate' && method === 'POST') {
          return send(202, { job: creator.generate(id, await readJson(request, 8192)) });
        }
        if (action === 'subtitles' && method === 'GET') {
          return send(200, creator.subtitleAss(id));
        }
        if (action === 'archive' && method === 'GET') {
          const assets = params.assets === '1';
          if (params.assets != null && !['0', '1'].includes(params.assets)) throw fail('归档参数无效。');
          return send(200, await creator.exportArchive(id, { assets }));
        }
        throw fail('此项目操作不支持该请求方法。', 405);
      }
      if (method === 'GET' && pathname === '/douyin/session') return send(200, await account.status());
      if (method === 'GET' && pathname === '/douyin/session/sources') return send(200, await account.sources({ signal: requestSignal() }));
      if (method === 'GET' && pathname === '/douyin/session/qrcode') return send(200, await account.qrcode({ signal: requestSignal() }));
      if (method === 'GET' && pathname === '/douyin/session/verification') return send(200, await account.verification({ signal: requestSignal() }));
      if (method === 'POST' && pathname === '/douyin/session/connect') {
        const body = await readJson(request, 4096);
        keys(body, ['browser', 'fresh', 'accountId']);
        return send(200, await account.connect({ browser: body.browser, fresh: body.fresh, accountId: body.accountId, signal: requestSignal() }));
      }
      if (method === 'POST' && pathname === '/douyin/session/confirm') {
        const body = await readJson(request, 4096);
        keys(body, ['id', 'readPermissions', 'adopt', 'accountId']);
        const confirmed = await account.confirm({ id: body.id, readPermissions: body.readPermissions, adopt: body.adopt, accountId: body.accountId }, { signal: requestSignal() });
        explore.reset({ release: false });
        return send(200, confirmed);
      }
      if (method === 'POST' && pathname === '/douyin/session/cancel') {
        const body = await readJson(request, 4096);
        keys(body, ['id']);
        return send(200, await account.cancelPending({ id: body.id }, { signal: requestSignal() }));
      }
      if (method === 'POST' && pathname === '/douyin/session/verification') {
        const body = await readJson(request, 4096);
        keys(body, ['action', 'code']);
        return send(200, await account.submitVerification({ action: body.action, code: body.code }, { signal: requestSignal() }));
      }
      if (method === 'POST' && pathname === '/douyin/session/login-window') {
        keys(await readJson(request), []);
        return send(200, await account.revealLoginWindow({ signal: requestSignal() }));
      }
      if (method === 'POST' && pathname === '/douyin/session/activate') {
        const body = await readJson(request, 4096);
        keys(body, ['accountId']);
        explore.reset({ release: true });
        return send(200, await account.activateAccount({ accountId: body.accountId }, { signal: requestSignal() }));
      }
      if (method === 'POST' && ['/douyin/session/login', '/douyin/session/logout', '/douyin/session/open'].includes(pathname)) {
        keys(await readJson(request), []);
        if (pathname.endsWith('/open')) return send(200, await account.open());
        if (pathname.endsWith('/logout')) explore.reset({ release: true });
        return send(200, pathname.endsWith('/login') ? await account.login() : account.logout());
      }
      if (method === 'GET' && pathname === '/pay/status') return send(200, pay?.status?.() ?? { enabled: false });
      if (method === 'GET' && pathname === '/settings') return send(200, { llm: publicLlmView(resolveRequestLlm(request, config)), ...settings.read() });
      if (method === 'PATCH' && pathname === '/settings') {
        const updated = settings.update(await readJson(request, 16_384));
        return send(200, { llm: publicLlmView(resolveRequestLlm(request, config)), ...updated });
      }
      if (method === 'GET' && pathname === '/health') {
        let collector = 'unreachable';
        try { await runner.collector.health(); collector = 'ok'; } catch { /* Explicit offline state. */ }
        // supervisor 缺席（测试/--once/托管被关闭）时给出 disabled 形状，字段保持稳定。
        const collectorDetail = { ...(supervisorStatus() ?? { mode: 'disabled', restarts: 0, lastError: null, hint: null }), healthy: collector === 'ok' };
        return send(200, { ok: true, collector, collectorDetail, apiVersion: 5,
          startedAt, buildId,
          bitable: bitableSync?.enabled() ? bitableSync.tables ? 'ok' : 'pending' : 'disabled',
          keywordMode: bitableSync?.enabled() ? 'bitable' : 'local', keywords: db.listEnabledKeywords().length,
          pipelineVersion, collection: runner.status?.() ?? { paused: false },
          soyoungItems: db.countSoyoungItems() });
      }
      if(method==='GET'&&pathname==='/integrations/bitable/status') return send(200,exchange.status());
      if(method==='POST'&&pathname==='/bitable/schema') {
        const body=await readJson(request);keys(body,['url','tableId']);return send(200,await exchange.schema(body));
      }
      if(method==='GET'&&pathname==='/imports')return send(200,{imports:imports.list()});
      if(method==='POST'&&pathname==='/imports/excel/preview') {
        const body=await readJson(request,3*1024*1024);keys(body,['filename','contentBase64','sheet','headerRow','mapping']);return send(201,await imports.excel(body));
      }
      if(method==='POST'&&pathname==='/imports/bitable/preview') {
        const body=await readJson(request);keys(body,['url','tableId','mapping']);return send(201,await imports.bitablePreview(body));
      }
      const imported=pathname.match(/^\/imports\/([0-9a-f-]{36})(?:\/(remap|commit))?$/);
      if(imported) {
        if(method==='GET'&&!imported[2])return send(200,imports.get(imported[1]));
        if(method==='POST'&&imported[2]){
          const body=await readJson(request);
          if(imported[2]==='commit'){keys(body,[]);return send(202,imports.commit(imported[1]));}
          keys(body,['mapping','sheet','headerRow']);return send(201,await imports.remap(imported[1],body));
        }
      }
      if(method==='POST'&&pathname==='/writebacks/preview') {
        const body=await readJson(request);keys(body,['url','tableId','workIdField','fields','workIds','importId']);
        const sourceImport=body.importId?imports.getWritebackSource(string(body.importId,'importId',36)):undefined;
        return send(201,await exchange.previewWriteback(body,sourceImport));
      }
      const writeback=pathname.match(/^\/writebacks\/([0-9a-f-]{36})(?:\/(execute))?$/);
      if(writeback){
        if(method==='POST'&&writeback[2]){keys(await readJson(request),[]);return send(200,await exchange.executeWriteback(writeback[1]));}
        if(method==='GET'&&!writeback[2]){const result=exchange.getWriteback(writeback[1]);return result?send(200,result):send(404,{error:'writeback_not_found'});}
      }
      if(method==='GET'&&pathname==='/accounts') {
        const source=params.source??'all';if(!['all','internal','external'].includes(source))throw fail('来源筛选无效');
        const f={source,...(params.q?{q:string(params.q,'q',200)}:{})};const limit=integer(params.limit,30,1,1000),offset=integer(params.offset,0,0,100000000);
        return send(200,{accounts:db.listAccounts({...f,limit,offset}),total:db.countAccounts(f),limit,offset});
      }
      if(method==='GET'&&pathname==='/comments') {
        const f={level:params.level??'all',since:dateBoundary(params.since),until:dateBoundary(params.until,true)};
        if(!['all','primary','reply'].includes(f.level))throw fail('评论层级筛选无效');
        if(f.since&&f.until&&f.since>f.until)throw fail('开始日期不能晚于截止日期');
        if(params.workId){if(!/^\d{5,30}$/.test(params.workId))throw fail('作品ID无效');f.workId=params.workId;}
        for(const key of ['account','q'])if(params[key])f[key]=string(params[key],key,200);
        if(params.format==='csv'){
          const rows=[];for(let offset=0;;offset+=1000){const part=db.queryComments({...f,limit:1000,offset});rows.push(...part);if(part.length<1000)break;}
          return csv(rows,commentColumns,'comments.csv');
        }
        if(params.format==='fullcsv'){
          // 搜索条件下全量宽表导出：作品级字段冗余展开 + 评论级明细 + 业务标注空列
          const rows=[];for(let offset=0;;offset+=1000){const part=db.queryComments({...f,limit:1000,offset});rows.push(...part);if(part.length<1000)break;}
          const decorated=rows.map((row,index)=>({...row,
            export_seq:index+1, 采集轮次:'',
            work_media_type_text: MEDIA_TYPE_TEXT[row.work_media_type] || row.work_media_type || '',
            work_tags: workTagsOf(row.work_caption),
            comment_level: row.parent_cid ? '二级回复' : '一级评论',
            评论期望收益:'', 直播链接:'', 直播状态:'', 性别:'', 医美分类:'', 医美评分:'', 采意标签:'', 认证状态:'', 待人工核:'',
          }));
          return csv(decorated,commentExportColumns,`comments-full-${new Date().toISOString().slice(0,10)}.csv`);
        }
        const limit=integer(params.limit,30,1,1000),offset=integer(params.offset,0,0,100000000);
        return send(200,{comments:db.queryComments({...f,limit,offset}),total:db.countComments(f),limit,offset});
      }
      // 删除单条本地评论（只删本地库记录，不动抖音平台上的评论）
      const commentSingle = pathname.match(/^\/comments\/([A-Za-z0-9_-]{1,128})$/);
      if (method === 'DELETE' && commentSingle) {
        const result = db.deleteComment(commentSingle[1]);
        if (!result.deleted) throw fail(result.reason || '评论不存在', 404, 'comment_not_found');
        return send(200, { ok: true, deleted: result.cid, work_id: result.work_id, author_nickname: result.author_nickname, content: result.content, children_removed: result.children_removed });
      }
      // 按作品清空本地评论
      const workComments = pathname.match(/^\/works\/(\d{5,30})\/comments$/);
      if (method === 'DELETE' && workComments) {
        if (!db.getWork(workComments[1])) throw fail('作品不存在', 404, 'work_not_found');
        const result = db.deleteCommentsByWork(workComments[1]);
        return send(200, { ok: true, deleted: result.deleted, work_id: result.work_id });
      }

      if (method === 'GET' && pathname === '/jobs') return send(200, { jobs: db.listJobs(integer(params.limit, 50, 1, 1000)) });
      if (method === 'POST' && pathname === '/jobs/resume') {
        const body = await readJson(request); keys(body, []);
        if (runner.status().reason === 'collector_unavailable') await runner.collector.health();
        return send(200, { ok: true, ...runner.resume() });
      }
      const retry = pathname.match(/^\/jobs\/([0-9a-f-]{36})\/retry$/);
      if (method === 'POST' && retry) {
        keys(await readJson(request), []);
        const failedJob = db.getJob(retry[1]);
        if (!failedJob) throw fail('任务不存在', 404, 'job_not_found');
        if (failedJob.status !== 'failed' || !failedJob.params) throw fail('该任务无法重试', 409, 'retry_unavailable');
        if (db.isDouyinSignedOut()) throw fail('工作台已退出抖音，请先登录。', 409, 'douyin_signed_out');
        const replacement = db.retryFor(failedJob.job_id);
        if (replacement) return send(200, { ...replacement, existing: true });
        if (failedJob.type !== 'refresh' && pay?.enabled) {
          const gate = await pay.submissionGate();
          if (gate) return send(gate.status, gate.body);
        }
        return send(202, runner.retry(failedJob));
      }
      const control = pathname.match(/^\/jobs\/([0-9a-f-]{36})\/(pause|resume|terminate)$/);
      if (method === 'POST' && control) {
        keys(await readJson(request), []);
        return send(200, { job: runner.control(control[1], control[2]) });
      }
      const job = pathname.match(/^\/jobs\/([0-9a-f-]{36})$/);
      if (method === 'GET' && job) { const result = db.getJob(job[1]); return result ? send(200, result) : send(404, { error: 'job_not_found' }); }
      if (method === 'DELETE' && job) return send(200, runner.deleteJob(job[1]));
      const action = pathname.match(/^\/jobs\/(keyword-search|link-import|refresh)$/);
      if (method === 'POST' && action) {
        // 收费闸门：关键词搜索与矩阵导入计费，refresh 不计；配置不完整或权益不可用时失败关闭。
        if (action[1] !== 'refresh' && pay?.enabled) {
          const gate = await pay.submissionGate();
          if (gate) return send(gate.status, gate.body);
        }
        const body = await readJson(request);
        let result;
        if (action[1] === 'keyword-search') {
          keys(body, ['keyword']);
          result = runner.startKeywordSearch(body.keyword == null ? null : string(body.keyword, 'keyword'));
        } else if (action[1] === 'link-import') {
          keys(body, ['links']);
          if (!Array.isArray(body.links) || !body.links.length || body.links.length > 1000) throw fail('links需要1–1000条链接');
          result = runner.startLinkImport(body.links.map(link => string(link, 'link', 4096)));
        } else {
          keys(body, ['scope', 'ids']);
          const scope = body.scope ?? 'internal';
          if (!['internal','external','all'].includes(scope)) throw fail('scope无效');
          if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.length > 1000 || body.ids.some(id => typeof id !== 'string' || !/^\d{5,30}$/.test(id)))) throw fail('ids需要作品ID数组');
          result = runner.startRefresh({ scope, ids: body.ids ?? [] });
        }
        return send(202, result);
      }
      if (method === 'GET' && pathname === '/keywords') return send(200, { keywords: db.listKeywords(), mode: bitableSync?.enabled() ? 'bitable' : 'local' });
      const keyword = pathname.match(/^\/keywords\/(\d+)$/);
      if ((pathname === '/keywords' && method === 'POST') || (keyword && ['PATCH','DELETE'].includes(method))) {
        if (bitableSync?.enabled()) throw fail('关键词由飞书管理，请在多维表格修改后同步', 409, 'keyword_source_managed');
        if (method === 'DELETE') {
          if (!db.archiveKeyword(Number(keyword[1]))) throw fail('关键词不存在', 404);
        } else {
          const body = await readJson(request); keys(body, ['word','enabled']);
          if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw fail('enabled需要布尔值');
          const changes = { ...body };
          if (method === 'POST' || body.word !== undefined) changes.word = string(body.word, 'word');
          if (method === 'POST') db.insertKeyword(changes.word, { enabled: changes.enabled !== false });
          else if (!db.updateKeyword(Number(keyword[1]), changes)) throw fail('关键词不存在', 404);
        }
        return send(200, { ok: true, keywords: db.listKeywords() });
      }
      if (method === 'GET' && pathname === '/works') {
        const filters = queryFilters(params);
        if (params.format === 'csv') return csv(allWorks(db, filters), workColumns, 'works.csv');
        const limit = integer(params.limit, 50, 1, 1000), offset = integer(params.offset, 0, 0, 100000000);
        return send(200, { works: db.listWorks({ ...filters, limit, offset }), total: db.countWorks(filters), limit, offset });
      }
      const workSingle = pathname.match(/^\/works\/(\d{5,30})$/);
      if (method === 'GET' && workSingle) {
        const row = db.getWork(workSingle[1]);
        if (!row) throw fail('作品不存在', 404, 'work_not_found');
        return send(200, row);
      }
      if (method === 'DELETE' && workSingle) {
        const result = db.deleteWork(workSingle[1]);
        if (!result.deleted) throw fail('作品不存在', 404, 'work_not_found');
        return send(200, { ok: true, deleted: result.aweme_id, caption: result.caption });
      }
      const comments = pathname.match(/^\/works\/(\d{5,30})\/comments(\.csv)?$/);
      if (method === 'GET' && comments) {
        const work = db.getWork(comments[1]);
        if (!work) throw fail('作品不存在', 404, 'work_not_found');
        const rows = db.listComments(comments[1]);
        return comments[2] ? csv(rows.map(row => ({ ...row, collection_status: work.collection_status ?? 'unknown', incomplete_flags: work.incomplete_flags })), commentColumns, `comments-${comments[1]}.csv`) : send(200, { work_id: comments[1], comments: rows, collection_status: work.collection_status, incomplete_flags: work.incomplete_flags });
      }
      if (method === 'GET' && pathname === '/reports') return send(200, { reports: listReports(db) });
      if (method === 'POST' && pathname === '/reports') {
        const body = await readJson(request); keys(body, ['title','source','since','until']);
        return send(201, createReport(db, queryFilters(body), body.title === undefined ? '抖音内容复盘' : string(body.title, 'title', 120)));
      }
      const report = pathname.match(/^\/reports\/([0-9a-f-]{36})$/);
      if (method === 'GET' && report) { const result = getReport(db, report[1]); return result ? send(200, result) : send(404, { error: 'report_not_found' }); }
      if (method === 'DELETE' && report) {
        const result = deleteReport(db, report[1]);
        if (!result.deleted) return send(404, { error: 'report_not_found' });
        return send(200, { ok: true, deleted: result.id });
      }
      if (method === 'POST' && ['/bitable/pull-keywords','/bitable/push-works'].includes(pathname)) {
        const body = await readJson(request); keys(body, []);
        if (!bitableSync?.enabled()) throw fail('未开启飞书同步', 409, 'sync_disabled');
        return send(200, pathname.endsWith('pull-keywords') ? { pulled: await bitableSync.pullKeywords() } : { pushed: await bitableSync.pushWorks() });
      }
      if (method === 'GET' && pathname === '/soyoung/items') {
        const limit = integer(params.limit, 100, 1, 500);
        const kind = params.kind || 'all';
        if (!['all', 'project', 'product'].includes(kind)) throw fail('kind 仅支持 all/project/product');
        const category = params.category || 'all';
        const q = params.q ? string(params.q, 'q', 200) : '';
        const offset = integer(params.offset, 0, 0, 100000000);
        const filters = { kind, category, q };
        return send(200, { items: soyoung.list({ ...filters, limit, offset }), total: db.countSoyoungItems(filters) });
      }
      if (method === 'POST' && pathname === '/soyoung/parse') {
        const body = await readJson(request); keys(body, ['url', 'text', 'kind', 'category']);
        const parsed = await soyoung.parseFromUrlOrText(body);
        return send(parsed.ok ? 200 : 422, parsed);
      }
      if (method === 'POST' && pathname === '/soyoung/seed-keywords') {
        const body = await readJson(request); keys(body, ['slugs', 'customWords', 'autoSearch']);
        return send(200, soyoung.seedKeywords(body));
      }
      if (method === 'GET' && pathname === '/downloads') {
        const limit = integer(params.limit, 50, 1, 200);
        if (params.workId && !/^\d{5,30}$/.test(params.workId)) throw fail('workId 格式无效');
        return send(200, { downloads: downloads.list({ workId: params.workId || null, limit }) });
      }
      if (method === 'POST' && pathname === '/downloads') {
        const body = await readJson(request);
        if (Object.hasOwn(body, 'collectorJobId')) {
          keys(body, ['collectorJobId']);
          if (typeof body.collectorJobId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.collectorJobId)) {
            throw fail('采集助手下载任务 ID 格式无效', 400, 'invalid_collector_job');
          }
          const source = await explore.provideDownload(body.collectorJobId);
          const files = downloads.archiveCollectorJob(body.collectorJobId, source);
          return send(202, { download: files[0], downloads: files });
        }
        keys(body, ['workId', 'url']);
        return send(202, { download: await downloads.enqueue(body) });
      }
      const mediaFile = pathname.match(/^\/downloads\/([0-9a-f-]{36})\/(file|preview)$/);
      if (['GET', 'HEAD'].includes(method) && mediaFile) {
        await transfer(request, response, downloadFile(downloads.get(mediaFile[1]), mediaFile[2] === 'preview'));
        return;
      }
      if (method === 'GET' && pathname === '/materials') {
        return send(200, materialPage(db.db, { ...params, limit: integer(params.limit, 24, 1, 100), offset: integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER) }));
      }
      if (method === 'GET' && pathname === '/breakdowns') {
        const type = params.type ?? 'ai_viral';
        if (!['all', 'ai_viral', 'hook'].includes(type)) throw fail('type 参数无效');
        if (params.workId && !/^\d{5,30}$/.test(params.workId)) throw fail('workId 格式无效');
        if (params.downloadId && !/^[a-f0-9-]{36}$/i.test(params.downloadId)) throw fail('downloadId 格式无效');
        return send(200, breakdowns.list(integer(params.limit, 30, 1, 100), integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER), {
          type,
          workId: params.workId || null,
          downloadId: params.downloadId || null,
        }));
      }
      if (method === 'POST' && pathname === '/breakdowns') {
        const body = await readJson(request, 8192);
        keys(body, ['url','downloadId','useVision']);
        return send(202, { breakdown: await breakdowns.submit(body, { llm: resolveRequestLlm(request, config) }) });
      }
      const breakdown = pathname.match(/^\/breakdowns\/([a-f0-9-]{36})(?:\/(clone|clone\.fcpxml|VIDEO\.md|assets\/([A-Za-z0-9_-]+\.jpg)))?$/);
      if (breakdown) {
        const [, id, action, frame] = breakdown;
        if (method === 'GET' && !action) return send(200, { breakdown: breakdowns.get(id) });
        if (method === 'POST' && action === 'clone') {
          const body = await readJson(request, 16_384); keys(body, ['title','brief']);
          for (const [field,max] of [['title',160],['brief',2000]]) {
            if (body[field] !== undefined && (typeof body[field] !== 'string' || body[field].length > max)) throw fail('克隆标题或改编要求过长或类型无效。');
          }
          return send(201, { clone: await breakdowns.clone(id, body) });
        }
        if (['GET','HEAD'].includes(method) && frame) {
          await transfer(request, response, breakdowns.frame(id, frame)); return;
        }
        if (['GET','HEAD'].includes(method) && ['VIDEO.md','clone.fcpxml'].includes(action)) {
          return send(200, breakdowns.export(id, action), {
            'Content-Type': action === 'VIDEO.md' ? 'text/markdown; charset=utf-8' : 'application/xml; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + action + '"',
          });
        }
      }
      if (method === 'GET' && pathname === '/analysis') {
        const workId = params.workId || '';
        const breakdownId = params.breakdownId || '';
        if (!workId && !breakdownId) throw fail('请指定要分析的作品或拆解记录。', 400);
        if (workId && !/^\d{5,30}$/.test(workId)) throw fail('作品 ID 格式无效。', 400);
        if (breakdownId && !/^[a-f0-9-]{36}$/i.test(breakdownId)) throw fail('拆解记录 ID 格式无效。', 400);
        return send(200, { analysis: await buildAnalysis(db.db, { workId, breakdownId, dataDir: config.dataDir, signal: request.signal }) });
      }
      if (method === 'POST' && pathname === '/analysis/compare') {
        const body = await readJson(request, 8192);
        keys(body, ['workId', 'breakdownId']);
        const workId = body.workId === undefined ? '' : String(body.workId);
        const breakdownId = body.breakdownId === undefined ? '' : String(body.breakdownId);
        if (!workId && !breakdownId) throw fail('请指定要分析的作品或拆解记录。', 400);
        if (workId && !/^\d{5,30}$/.test(workId)) throw fail('作品 ID 格式无效。', 400);
        if (breakdownId && !/^[a-f0-9-]{36}$/i.test(breakdownId)) throw fail('拆解记录 ID 格式无效。', 400);
        const llm = resolveRequestLlm(request, config);
        if (!llm?.enabled) throw fail('未检测到可用的 DSH 全局大模型配置，请先在 DSH 设置 → 模型 中完成配置后再生成对比差异。', 409, 'llm_disabled');
        const analysis = await buildAnalysis(db.db, { workId, breakdownId, dataDir: config.dataDir, signal: request.signal });
        return send(200, { comparison: await generateAnalysisComparison(llm, comparisonPayload(analysis)) });
      }
      const downloadSingle = pathname.match(/^\/downloads\/([0-9a-f-]{36})$/);
      if (downloadSingle) {
        if (method === 'GET') {
          const item = downloads.get(downloadSingle[1]);
          return item ? send(200, { download: item }) : send(404, { error: 'download_not_found' });
        }
        if (method === 'DELETE') {
          creator.guardRemoval(downloadSingle[1]);
          return send(200, await downloads.remove(downloadSingle[1]));
        }
      }
      if (method === 'GET' && pathname === '/studio/blueprints') {
        const limit = integer(params.limit, 50, 1, 200);
        const offset = integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const kind = params.kind || 'all';
        if (!['all', 'hook_lab', 'topic_radar', 'clone_plan', 'benchmark_compare'].includes(kind)) throw fail('kind 参数无效');
        if (params.workId && !/^\d{5,30}$/.test(params.workId)) throw fail('workId 格式无效');
        return send(200, {
          blueprints: db.listBlueprints({ kind, workId: params.workId || null, limit, offset }),
          total: db.countBlueprints({ kind, workId: params.workId || null }),
          limit,
          offset,
        });
      }
      const blueprintSingle = pathname.match(/^\/studio\/blueprints\/([0-9a-f-]{36})(?:\/(export\.html))?$/);
      if (blueprintSingle) {
        const [, bpId, exportAction] = blueprintSingle;
        if (exportAction === 'export.html') {
          if (!['GET', 'HEAD'].includes(method)) throw fail('导出仅支持 GET', 405);
          const bp = db.getBlueprint(bpId);
          if (!bp) return send(404, { error: 'blueprint_not_found' });
          const html = await exportBlueprintHtml(bp, { dataDir: config.dataDir });
          return send(200, method === 'HEAD' ? '' : html, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': `attachment; filename="med-sop-${bp.kind}-${bpId.slice(0, 8)}.html"`,
          });
        }
        if (method === 'GET') {
          const bp = db.getBlueprint(bpId);
          return bp ? send(200, { blueprint: bp }) : send(404, { error: 'blueprint_not_found' });
        }
        if (method === 'DELETE') {
          const del = db.deleteBlueprint(bpId);
          return del.deleted ? send(200, { ok: true, ...del }) : send(404, { error: 'blueprint_not_found' });
        }
      }
      if (method === 'POST' && pathname === '/studio/benchmark-compare') {
        const body = await readJson(request); keys(body, ['workIds', 'soyoungSlug', 'persona']);
        if (!Array.isArray(body.workIds)) throw fail('workIds 必须是数组');
        return send(201, { blueprint: await studio.createBenchmarkCompare(body, { llm: resolveRequestLlm(request, config) }) });
      }
      if (method === 'POST' && pathname === '/studio/hook-lab') {
        const body = await readJson(request); keys(body, ['workId', 'customCaption', 'soyoungSlug']);
        return send(201, { blueprint: await studio.createHookLab(body, { llm: resolveRequestLlm(request, config) }) });
      }
      if (method === 'POST' && pathname === '/studio/topic-radar') {
        const body = await readJson(request); keys(body, ['category', 'soyoungSlugs', 'keyword', 'limit']);
        return send(201, { blueprint: await studio.createTopicRadar(body, { llm: resolveRequestLlm(request, config) }) });
      }
      if (method === 'POST' && pathname === '/studio/clone-plan') {
        const body = await readJson(request); keys(body, ['workId', 'soyoungSlug', 'persona', 'assetIds', 'sourceHookId', 'openingText', 'sourceBenchmarkId', 'directionIndex', 'breakdownId']);
        if (body.sourceHookId !== undefined) body.sourceHookId = string(body.sourceHookId, '来源拆解 ID', 64);
        if (body.sourceBenchmarkId !== undefined) body.sourceBenchmarkId = string(body.sourceBenchmarkId, '来源标杆对照 ID', 64);
        if (body.breakdownId !== undefined && body.breakdownId !== null && body.breakdownId !== '') body.breakdownId = string(body.breakdownId, '视频拆解 ID', 64);
        if (body.openingText !== undefined) body.openingText = string(body.openingText, '分镜开场', 500);
        if (body.directionIndex !== undefined) {
          const idx = Number(body.directionIndex);
          if (!Number.isInteger(idx) || idx < 0 || idx > 2) throw fail('directionIndex 必须是 0–2 的整数');
          body.directionIndex = idx;
        }
        return send(201, { blueprint: await studio.createClonePlan(body, { llm: resolveRequestLlm(request, config) }) });
      }
      if (method === 'GET' && pathname === '/assets') {
        const limit = integer(params.limit, 50, 1, 200);
        const source = params.source || null;
        const authorizationStatus = params.authorizationStatus || null;
        if (source && !['own_finished', 'authorized_grant'].includes(source)) throw fail('source 仅支持 own_finished / authorized_grant');
        if (authorizationStatus && !['pending', 'authorized', 'revoked'].includes(authorizationStatus)) throw fail('authorizationStatus 无效');
        const soyoungSlug = params.soyoungSlug ? string(params.soyoungSlug, 'soyoungSlug', 80) : null;
        return send(200, { assets: library.list({ source, authorizationStatus, soyoungSlug, limit }) });
      }
      if (method === 'POST' && pathname === '/assets') {
        const body = await readJson(request);
        keys(body, ['title', 'source', 'authorizationStatus', 'soyoungSlug', 'filePath', 'fileName', 'notes', 'tags']);
        return send(201, { asset: library.create(body) });
      }
      const assetSingle = pathname.match(/^\/assets\/([0-9a-f-]{36})$/);
      if (assetSingle) {
        if (method === 'GET') {
          const asset = library.get(assetSingle[1]);
          return asset ? send(200, { asset }) : send(404, { error: 'asset_not_found', message: '素材不存在' });
        }
        if (method === 'PATCH') {
          const body = await readJson(request);
          keys(body, ['title', 'source', 'authorizationStatus', 'soyoungSlug', 'filePath', 'fileName', 'notes', 'tags']);
          const asset = library.update(assetSingle[1], body);
          return asset ? send(200, { asset }) : send(404, { error: 'asset_not_found', message: '素材不存在' });
        }
        if (method === 'DELETE') {
          const del = library.remove(assetSingle[1]);
          return del.deleted ? send(200, { ok: true, ...del }) : send(404, { error: 'asset_not_found', message: '素材不存在' });
        }
      }
      if (method === 'POST' && pathname === '/studio/compliance-check') {
        const body = await readJson(request); keys(body, ['text']);
        return send(200, studio.checkCompliance(string(body.text, 'text', 20_000)));
      }
      // 证照清单是运营人员本地填报，不是政府部门核验结果。未齐时生成接口仍可保存草稿。
      if (pathname === '/studio/credentials') {
        if (method === 'GET') return send(200, studio.getCredentialProfile());
        if (method === 'POST') {
          const body = await readJson(request);
          keys(body, ['institutionLicense', 'physicianQualification', 'adReviewCertificate', 'attested']);
          return send(200, studio.saveCredentialProfile(body));
        }
      }
      const blueprintExport = pathname.match(/^\/studio\/blueprints\/([0-9a-f-]{36})\/export$/);
      if (method === 'POST' && blueprintExport) {
        const body = await readJson(request);
        keys(body, []);
        return send(200, studio.exportPublishReady(blueprintExport[1]));
      }
      return send(404, { error: 'not_found', message: '管道服务未提供该接口。若管道进程早于当前代码启动，请重启管道服务后重试。' });
    } catch (error) {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      const unique = String(error.message).includes('UNIQUE constraint');
      return send(unique ? 409 : error.status ?? 500, { error: unique ? 'already_exists' : error.code ?? 'internal_error', message: unique ? '关键词已存在（包括已归档记录）' : error.message });
    }
  });
  server.hasActiveTransfers = () => activeFileStreams > 0;
  server.stopCreativeWork = () => Promise.all([breakdowns.stop(), media.stop(), creator.stop()]);
  server.on('close', () => { explore.reset({ release: true }); breakdowns.stop(); media.stop(); creator.stop(); void account.close().catch(() => {}); });
  server.listen(config.server.port, '127.0.0.1', () => log.log(`[server] 管道 API: http://127.0.0.1:${server.address().port}`));
  return server;
}
