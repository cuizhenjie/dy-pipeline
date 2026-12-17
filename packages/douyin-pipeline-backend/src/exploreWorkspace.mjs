import { CollectorError } from './collector.mjs';
import { splitByRelevance } from './relevance.mjs';

const invalid = () => new CollectorError('invalid_explore_request', '作品搜索请求无效。', 400);
const unavailable = () => new CollectorError('explore_resource_expired', '本次搜索会话已结束，请重新打开作品。', 409);
const idPattern = /^[\w:-]{1,160}$/;
const uuid = /^[a-f0-9-]{36}$/;
const creatorKeys = new Set(['index_hot_topic', 'daren_valid_date', 'daren_suggest', 'daren_info', 'daren_trend', 'daren_work_average', 'daren_top_videos', 'daren_fans']);
const readKinds = new Set(['users','videos','profile','detail','comments','replies','sharees']);
function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
}
function validText(value, size) { return typeof value === 'string' && value.length > 0 && value.length <= size && !/[\u0000-\u001f]/u.test(value); }
function remember(map, id, value) {
  if (!idPattern.test(id || '')) throw invalid();
  if (!map.has(id) && map.size >= 500) map.delete(map.keys().next().value);
  map.set(id, value);
}
function known(map, id) {
  if (!idPattern.test(id || '') || !map.has(id)) throw unavailable();
  return map.get(id);
}
function downloadInput(values) {
  object(values, ['url','keepExplore','playback','quality','mode']);
  let url;
  try { url = new URL(values.url); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || !['douyin.com','www.douyin.com','m.douyin.com'].includes(url.hostname) || url.username || url.password || url.port
      || !/^\/(?:share\/)?(?:video|note)\/\d{5,30}\/?$/.test(url.pathname)) throw invalid();
  if (values.quality && !['auto','2160p','1440p','1080p','720p','540p','480p','360p'].includes(values.quality)) throw invalid();
  if (values.mode && !['combined','split','audio','video'].includes(values.mode)) throw invalid();
  if (['playback','keepExplore'].some(key => key in values && typeof values[key] !== 'boolean')) throw invalid();
  return { ...values, url: url.origin + url.pathname };
}

// 抖音的搜索接口会把推荐视频混进结果，接口不标记；上游只在翻页时用整页启发式拦一次，
// 首屏完全不校验（collector/directExplorer.mjs 的 offTopic 带 session.items.size 前置条件）。
// 这里按搜索词逐条判一次，明显不沾边的推荐位先剔掉：搜什么看到什么。
// 只用于「搜索内容」（kind=videos）：「搜索用户」的昵称本就不含搜索词，按字面筛会误伤。
function dropOffTopic(result, values) {
  if (values.kind !== 'videos' || !values.query || !Array.isArray(result?.items)) return result;
  const { kept } = splitByRelevance(result.items, values.query);
  // The collector returns the cumulative, deduplicated snapshot, including on pagination.
  return { ...result, items: kept, relevance: { sourceCount: result.items.length, keptCount: kept.length } };
}

function archiveExploreResult(db, values, result, sessionState) {
  if (!db || !result || typeof result !== 'object') return;
  const extractWorkId = video => {
    const candidate = String(video?.videoId ?? video?.id ?? '').split(':').pop();
    return /^\d{5,30}$/.test(candidate || '') ? candidate : null;
  };
  const archiveAccount = (user, { dedupe = true } = {}) => {
    if (!user || typeof user !== 'object' || !user.id) return;
    const uid = String(user.id).trim();
    if (!uid || (dedupe && sessionState?.archivedAccounts.has(uid))) return;
    db.upsertAccount?.(user, 'external');
    sessionState?.archivedAccounts.add(uid);
  };
  const archiveVideo = (video, { keyword = null, fallbackProfile = null, dedupe = true } = {}) => {
    const workId = extractWorkId(video);
    if (!workId) return null;
    if (dedupe && sessionState?.archivedWorks.has(workId)) return workId;
    const enriched = !video.authorProfile?.id && fallbackProfile?.id
      ? { ...video, authorProfile: fallbackProfile }
      : video;
    db.upsertWork?.(enriched, { source: 'external', keyword });
    db.ensureWorkCollection?.(workId, { status: 'partial', flags: ['explore_search_archive'] });
    sessionState?.archivedWorks.add(workId);
    return workId;
  };
  const ensureStubWork = workId => {
    if (db.getWork?.(workId)) return;
    db.upsertWork?.({ videoId: workId }, { source: 'external' });
    db.ensureWorkCollection?.(workId, { status: 'partial', flags: ['explore_search_archive'] });
  };
  const archiveComments = (items, workId, { rootCommentId = null } = {}) => {
    if (!/^\d{5,30}$/.test(workId) || !Array.isArray(items) || !items.length) return;
    ensureStubWork(workId);
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.text == null && !item.id) continue;
      const key = item.id ? String(item.id) : null;
      if (key && sessionState?.archivedComments.has(key)) continue;
      const payload = rootCommentId
        ? { ...item, parentId: item.parentId ?? rootCommentId, rootCommentId: item.rootCommentId ?? rootCommentId ?? item.parentId ?? null }
        : item;
      try {
        db.insertComment?.(payload, workId);
        if (key) sessionState?.archivedComments.add(key);
      } catch { /* 冲突评论跳过，不中断其余搜索结果归档。 */ }
    }
  };
  const run = () => {
    if (values.kind === 'videos') {
      const keyword = (values.query || sessionState?.query || '').trim() || null;
      for (const item of Array.isArray(result.items) ? result.items : []) {
        archiveVideo(item, { keyword });
      }
      return;
    }
    if (values.kind === 'users') {
      for (const item of Array.isArray(result.items) ? result.items : []) {
        archiveAccount(item);
      }
      return;
    }
    if (values.kind === 'profile') {
      archiveAccount(result.profile, { dedupe: false });
      for (const item of Array.isArray(result.items) ? result.items : []) {
        archiveVideo(item, { fallbackProfile: result.profile });
      }
      return;
    }
    if (values.kind === 'detail') {
      archiveAccount(result.profile, { dedupe: false });
      const detailWorkId = result.video ? archiveVideo(result.video, { fallbackProfile: result.profile, dedupe: false }) : null;
      if (detailWorkId && Array.isArray(result.items) && result.items.length) {
        archiveComments(result.items, detailWorkId);
      }
      return;
    }
    if (values.kind === 'comments') {
      archiveComments(result.items, String(values.id || sessionState?.workId || ''));
      return;
    }
    if (values.kind === 'replies') {
      archiveComments(result.items, String(values.id || sessionState?.workId || ''), {
        rootCommentId: values.commentId || sessionState?.commentId || null,
      });
    }
  };
  try {
    if (typeof db.transaction === 'function') db.transaction(run);
    else run();
  } catch { /* 搜索结果归档异常不应阻断前端在线探索返回。 */ }
}

const HOT_TOPICS_CACHE_MS = 180_000;
const HOT_TOPICS_TIMEOUT_MS = 4000;
function normalizeLiveTopics(raw) {
  if (!raw || typeof raw !== 'object' || Number(raw?.BaseResp?.StatusCode ?? 0) !== 0) return [];
  const byName = new Map();
  for (const [board, list] of [['current', raw.current], ['rocketing', raw.rocketing]]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const name = typeof entry?.topic_name === 'string' ? entry.topic_name.trim() : '';
      if (!name) continue;
      const index = Number.isFinite(Number(entry?.topic_index)) ? Number(entry.topic_index) : 0;
      const rank = Number.isFinite(Number(entry?.rank)) ? Number(entry.rank) : 0;
      const flag = Number(entry?.rank_flag);
      const trend = flag > 0 ? 1 : flag < 0 ? -1 : 0;
      const category = typeof entry?.category === 'string' ? entry.category.trim() : '';
      const existing = byName.get(name);
      if (!existing || index > existing.index) {
        byName.set(name, { name, index, rank, trend, board, category });
      }
    }
  }
  return [...byName.values()];
}

// This is the complete surface used by the embedded ExploreWorkspace. Browser login,
// pairing, account management and arbitrary collector paths never enter this bridge.
export class ExploreWorkspaceBridge {
  constructor({ collector, session, config, db = null }) {
    Object.assign(this, { collector, session, config, db });
    this.reset();
  }
  reset({ release = false } = {}) {
    this.lifetime?.abort();
    if (release && this.sessions?.size) void this.collector.releaseWorkspaceSessions?.([...this.sessions.keys()]).catch(() => {});
    this.lifetime = new AbortController();
    this.owner = null;
    this.sessionAccountId = null;
    this.sessions = new Map();
    this.jobs = new Map();
    this.liveHotTopicsCache = null;
  }
  async checkAccount(expected) {
    const result = await this.session.status();
    if (result.state !== 'connected') {
      this.reset();
      throw new CollectorError(result.signedOut ? 'douyin_signed_out' : 'login_required', result.message || '请先登录抖音并授权读取作品。', 409);
    }
    const identity = result.accountId || result.name || 'active';
    if (identity !== this.owner) { this.reset(); this.owner = identity; }
    this.sessionAccountId = result.accountId || null;
    if (expected && expected !== identity) throw unavailable();
    return this.sessions;
  }
  async request(envelope, signal, { llm } = {}) {
    object(envelope, ['route','method','values','account']);
    let { route, method, values = {} } = envelope;
    if (typeof route !== 'string' || !/^\/v1\/[A-Za-z0-9/-]{1,160}$/.test(route) || !['GET','POST','DELETE'].includes(method)) throw invalid();
    const scope = await this.checkAccount(envelope.account);
    const lifetime = this.lifetime.signal;
    const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const current = () => { if (scope !== this.sessions || signal?.aborted) throw unavailable(); };
    current();
    const sessions = this.sessions, jobs = this.jobs;
    if (method === 'POST' && route === '/v1/explore/read') {
      object(values, ['kind','query','id','commentId','sessionId']);
      if (!readKinds.has(values.kind) || ('query' in values && !validText(values.query, 200))
        || ['id','commentId'].some(key => key in values && !idPattern.test(values[key]))) throw invalid();
      if (values.sessionId) known(sessions, values.sessionId);
      const shouldRecordSearch = ['videos', 'users'].includes(values.kind) && !values.sessionId && Boolean(values.query);
      const recordSearchSafe = resultCount => {
        if (!shouldRecordSearch) return;
        try { this.db?.recordExploreSearch?.(values.query, { kind: values.kind, resultCount }); } catch { /* ignore history persistence errors */ }
      };
      let result;
      try {
        result = await this.collector.read(values);
      } catch (error) {
        if (!['invalid_explore_request', 'login_required', 'douyin_signed_out'].includes(error?.code)) {
          recordSearchSafe(null);
        }
        throw error;
      }
      const closedDuringRead = values.sessionId && !sessions.has(values.sessionId);
      if (operation.aborted || closedDuringRead) {
        // A canceled continuation still belongs to the visible list. Only reclaim an unowned session.
        if (result.sessionId && !this.sessions.has(result.sessionId)) {
          await this.collector.closeSession([result.sessionId]).catch(() => {});
        }
        recordSearchSafe(null);
        throw unavailable();
      }
      const priorSession = values.sessionId ? sessions.get(values.sessionId) : null;
      const sessionState = priorSession && result.sessionId === values.sessionId
        ? priorSession
        : {
          kind: values.kind,
          query: values.query || priorSession?.query || null,
          workId: values.id || priorSession?.workId || null,
          commentId: values.commentId || priorSession?.commentId || null,
          archivedWorks: new Set(),
          archivedAccounts: new Set(),
          archivedComments: new Set(),
        };
      remember(sessions, result.sessionId, sessionState);
      const filtered = dropOffTopic(result, values);
      recordSearchSafe(Array.isArray(filtered?.items) ? filtered.items.length : null);
      archiveExploreResult(this.db, values, filtered, sessionState);
      return filtered;
    }
    if (method === 'POST' && route === '/v1/explore/close') {
      object(values, ['sessionIds']);
      if (!Array.isArray(values.sessionIds) || values.sessionIds.length > 120) throw invalid();
      const ids = values.sessionIds.filter(id => sessions.has(id));
      ids.forEach(id => sessions.delete(id));
      await this.collector.closeSession(ids);
      return { ok: true };
    }
    if (method === 'POST' && route === '/v1/creator/read') {
      object(values, ['requests']);
      if (!Array.isArray(values.requests) || !values.requests.length || values.requests.length > 8) throw invalid();
      for (const query of values.requests) {
        object(query, ['key','params']);
        if (!creatorKeys.has(query.key)) throw invalid();
        object(query.params ?? {}, ['keyword','user_id','start_date','end_date']);
        if (Object.values(query.params ?? {}).some(value => !validText(String(value), 100))) throw invalid();
      }
    } else if (method === 'POST' && ['/v1/explore/interact','/v1/explore/react','/v1/explore/seen'].includes(route)) {
      if (route.endsWith('/seen')) object(values, ['awemeId','authorId','previous']);
      else {
        object(values, ['sessionId','requestId','awemeId','action','desired','text','replyTo','replyToReply','targetId']);
        if (!['like','collect','comment','follow','share'].includes(values.action)) throw invalid();
        if (route.endsWith('/interact')) known(sessions, values.sessionId);
      }
    } else if (route === '/v1/downloads' && method === 'POST') {
      values = downloadInput(values);
    } else if (/^\/v1\/downloads\/[0-9a-f-]{36}$/.test(route) && ['GET','DELETE'].includes(method)) {
      known(jobs, route.split('/').at(-1));
    } else if (/^\/v1\/video-analysis\/\d{5,30}$/.test(route)) {
      if (method === 'POST') {
        object(values, ['kind','withFrames','title','engine','config','videoConfig']);
        if (!['transcript','notes','script'].includes(values.kind) || !['qwen','bcut'].includes(values.engine)
          || typeof values.withFrames !== 'boolean' || (values.title && !validText(values.title, 1000))) throw invalid();
        const { kind, withFrames, title, engine } = values;
        values = { kind, withFrames, title, engine };
        if (kind !== 'transcript') {
          const { enabled, model, baseUrl, apiKey } = llm ?? this.config.llm ?? {};
          if (!enabled || !model || !baseUrl) throw new CollectorError('llm_not_configured', '未检测到可用的 DSH 全局大模型配置，请先在 DSH 设置 → 模型 中完成配置后再解析。', 409);
          // Only the explicitly configured model endpoint is used, never a renderer-supplied endpoint or credential.
          values.config = { model, baseUrl, apiKey, runtime: 'api' };
        }
      }
      if (this.sessionAccountId) route += '?account=' + encodeURIComponent(this.sessionAccountId);
    } else throw invalid();
    const response = await this.collector.workspaceRequest(method, route, method === 'POST' ? values : undefined, { signal: operation });
    const data = await response.json().catch(() => null);
    current();
    if (!response.ok || !data || typeof data !== 'object') {
      throw new CollectorError(data?.error || 'explore_failed', data?.message || '采集助手未返回有效的作品数据。', response.ok ? 502 : response.status);
    }
    if (route.startsWith('/v1/downloads') && data.job) {
      const job = data.job;
      if (!uuid.test(job.id) || (method === 'GET' && route !== '/v1/downloads/' + job.id)) throw invalid();
      const old = jobs.get(job.id);
      const origin = old ?? { sourceUrl: values.url, mode: values.mode || 'combined', playback: values.playback === true };
      remember(jobs, job.id, {
        ...origin, status: job.status, streamKey: job.streamKey || old?.streamKey || null,
        fileNames: Array.isArray(job.fileNames) && job.fileNames.length ? job.fileNames : [job.fileName],
        reportedMode: job.mode || 'combined',
      });
      if (job.streamKey) job.streamKey = 'local';
    }
    if (method === 'DELETE' && route.startsWith('/v1/downloads/')) jobs.delete(route.split('/').at(-1));
    return data;
  }
  async provideDownload(id) {
    await this.checkAccount();
    const job = known(this.jobs, id);
    if (job.playback || job.status !== 'complete' || job.reportedMode !== job.mode || !job.sourceUrl ||
        job.fileNames.length !== (job.mode === 'split' ? 2 : 1) ||
        job.fileNames.some(name => !validText(name, 255) || /[\\/]/.test(name))) {
      throw new CollectorError('explore_download_unavailable', '本账号的采集助手下载文件尚未准备好或不完整。', 409);
    }
    const signal = this.lifetime.signal;
    return {
      owner: this.owner, sourceUrl: job.sourceUrl, fileNames: [...job.fileNames], signal,
      openFile: async index => {
        signal.throwIfAborted();
        if (!Number.isInteger(index) || index < 0 || index >= job.fileNames.length) throw invalid();
        return this.media(id, 'file', new URLSearchParams({ index: String(index) }), { signal });
      },
    };
  }
  async media(id, kind, params, { range, signal } = {}) {
    await this.checkAccount();
    const job = known(this.jobs, id);
    const lifetime = this.lifetime.signal;
    const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    if (!['file','stream'].includes(kind)) throw invalid();
    const allowed = kind === 'file' ? ['index'] : ['key','live'];
    if ([...params].some(([key, value]) => !allowed.includes(key) || params.getAll(key).length !== 1 ||
      (key === 'key' ? value !== 'local' : !/^\d{1,3}$/.test(value)))) throw invalid();
    const query = new URLSearchParams(params);
    if (kind === 'stream') {
      if (!job.streamKey) throw unavailable();
      query.set('key', job.streamKey);
    }
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw invalid();
    return this.collector.workspaceRequest('GET', '/v1/downloads/' + id + '/' + kind + (query.size ? '?' + query : ''), undefined, { range, signal: operation });
  }
  async readLiveHotTopics({ refresh = false, signal } = {}) {
    try {
      const status = await this.session.status();
      if (status?.state !== 'connected' || typeof this.collector?.workspaceRequest !== 'function') {
        return { status: 'unavailable', items: [] };
      }
      const identity = status.accountId || status.name || 'active';
      if (identity !== this.owner) {
        this.reset();
        this.owner = identity;
      }
      this.sessionAccountId = status.accountId || null;
      const now = Date.now();
      const cached = this.liveHotTopicsCache;
      if (!refresh && cached && cached.identity === identity && now - cached.at < HOT_TOPICS_CACHE_MS) {
        return { status: 'ok', items: cached.items };
      }
      const timeout = AbortSignal.timeout(HOT_TOPICS_TIMEOUT_MS);
      const opSignal = signal ? AbortSignal.any([signal, timeout, this.lifetime.signal]) : AbortSignal.any([timeout, this.lifetime.signal]);
      const response = await this.collector.workspaceRequest('POST', '/v1/creator/read', {
        requests: [{ key: 'index_hot_topic' }],
      }, { signal: opSignal });
      if (!response?.ok) return { status: 'unavailable', items: [] };
      const payload = await response.json().catch(() => null);
      const raw = payload?.results?.[0]?.data;
      const items = normalizeLiveTopics(raw);
      if (!items.length) return { status: 'unavailable', items: [] };
      this.liveHotTopicsCache = { identity, at: Date.now(), items };
      return { status: 'ok', items };
    } catch {
      return { status: 'unavailable', items: [] };
    }
  }
}
