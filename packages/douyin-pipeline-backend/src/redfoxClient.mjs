import { CollectorClient } from './collector.mjs';

const ROUTES = {
  search: '/story/api/dyData/searchArticle',
  search_wide: '/story/api/dy/data/searchWork',
  daily_hot: '/story/api/dy/search/likesRank',
  weekly_rise: '/story/api/dy/search/getWeeklyRank',
  video_download: '/story/api/parseWork/videoDownload/douyin',
};

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizePublishTime(value) {
  if (!value) return null;
  if (typeof value === 'number') {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function extractWorkId(item) {
  const candidates = [item?.workId, item?.awemeId, item?.aweme_id, item?.id, item?.workUrl, item?.url];
  for (const raw of candidates) {
    if (!raw) continue;
    const str = String(raw);
    const match = str.match(/(\d{5,30})/u);
    if (match) return match[1];
  }
  return null;
}

export class RedfoxClient {
  constructor({ config, db, fetchImpl = fetch } = {}) {
    this.config = config;
    this.db = db;
    this.fetchImpl = fetchImpl;
  }

  get apiKey() {
    return String(process.env.REDFOX_API_KEY || this.config?.redfox?.apiKey || '').trim();
  }

  get baseUrl() {
    return this.config?.redfox?.baseUrl || 'https://redfox.hk';
  }

  isConfigured() {
    return this.apiKey.length > 0;
  }

  canFallback() {
    return this.isConfigured() && Boolean(this.config?.redfox?.fallbackOnCollectorOffline || this.config?.redfox?.enabled);
  }

  status() {
    return {
      configured: this.isConfigured(),
      enabled: Boolean(this.config?.redfox?.enabled),
      fallbackOnCollectorOffline: Boolean(this.config?.redfox?.fallbackOnCollectorOffline),
    };
  }

  async #call(routeKey, body = {}) {
    if (!this.isConfigured()) {
      throw Object.assign(new Error('未配置 RedFox API Key（请设置 REDFOX_API_KEY 或在桌面设置中配置）'), { status: 400, code: 'redfox_key_missing' });
    }
    const route = ROUTES[routeKey];
    if (!route) throw Object.assign(new Error('不支持的 RedFox 接口'), { status: 400, code: 'invalid_redfox_route' });
    const url = new URL(route, this.baseUrl);
    const response = await this.fetchImpl(url.href, {
      method: 'POST',
      headers: {
        REDFOX_API_KEY: this.apiKey,
        'X-API-KEY': this.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw Object.assign(new Error(`RedFox 返回非 JSON 响应（HTTP ${response.status}）`), { status: 502, code: 'redfox_invalid_response' });
    }
    if (!response.ok || payload?.code !== 2000) {
      throw Object.assign(
        new Error(payload?.msg || payload?.message || `RedFox 请求失败（code=${payload?.code ?? response.status}）`),
        { status: response.status >= 400 ? response.status : 502, code: `redfox_${payload?.code ?? 'failed'}` }
      );
    }
    return payload;
  }

  normalizeItem(item) {
    const id = extractWorkId(item);
    if (!id) return null;
    const pureId = CollectorClient.pureId(id);
    const caption = item?.title ?? item?.content ?? item?.desc ?? null;
    const topics = typeof caption === 'string' ? [...new Set((caption.match(/#[^#\s]+/g) || []).slice(0, 12))] : [];
    const authorId = item?.authorId || item?.secUserId || item?.sec_uid || (item?.accountName ? `redfox:${item.accountName}` : null);
    return {
      videoId: pureId,
      url: item?.workUrl || item?.url || `https://www.douyin.com/video/${pureId}`,
      title: caption,
      publishedAt: normalizePublishTime(item?.publishTime ?? item?.createTime ?? item?.publishedAt),
      mediaType: item?.workType === 'image' || item?.mediaType === 'image' ? 'image' : 'video',
      durationSeconds: toNumber(item?.duration),
      coverUrl: item?.coverUrl ?? item?.cover ?? null,
      playUrl: item?.videoUrl ?? item?.playUrl ?? null,
      topics,
      authorProfile: authorId ? {
        id: String(authorId),
        handle: item?.douyinId ?? item?.uniqueId ?? null,
        name: item?.accountName ?? item?.nickname ?? item?.authorName ?? null,
        followers: toNumber(item?.followerCount),
      } : null,
      stats: {
        playCount: toNumber(item?.playCount),
        diggCount: toNumber(item?.likeCount ?? item?.diggCount),
        commentCount: toNumber(item?.commentCount),
        collectCount: toNumber(item?.collectCount ?? item?.favoriteCount),
        shareCount: toNumber(item?.shareCount),
      },
    };
  }

  async searchHotWorks({ keyword = '', mode = 'search', sortType = 4, offset = 0 } = {}) {
    const routeKey = ['daily_hot', 'weekly_rise', 'search_wide'].includes(mode) ? mode : 'search';
    if (routeKey.startsWith('search') && !String(keyword || '').trim()) {
      throw Object.assign(new Error('关键词搜索模式需要提供 keyword'), { status: 400, code: 'missing_keyword' });
    }
    const body = routeKey.startsWith('search')
      ? { keyword: String(keyword).trim(), sortType: Number(sortType) || 4, offset: Number(offset) || 0 }
      : { offset: Number(offset) || 0 };
    const payload = await this.#call(routeKey, body);
    const list = Array.isArray(payload?.data?.list) ? payload.data.list : Array.isArray(payload?.data) ? payload.data : [];
    const saved = [];
    for (const raw of list) {
      const normalized = this.normalizeItem(raw);
      if (!normalized) continue;
      const awemeId = this.db.upsertWork(normalized, {
        source: 'external',
        keyword: routeKey.startsWith('search') ? String(keyword).trim() : `榜单:${routeKey}`,
      });
      this.db.setWorkCollection(awemeId, {
        status: 'partial',
        flags: ['redfox_no_comments'],
      });
      saved.push(this.db.getWork(awemeId));
    }
    return {
      ok: true,
      mode: routeKey,
      keyword: String(keyword || '').trim() || null,
      found: list.length,
      kept: saved.length,
      hasMore: Boolean(payload?.data?.hasMore),
      works: saved,
    };
  }

  async parseVideoDownload(workUrl) {
    const payload = await this.#call('video_download', { url: String(workUrl || '').trim() });
    const data = payload?.data || {};
    const allowHttpLoopback = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/u.test(this.baseUrl);
    const acceptUrl = candidate => typeof candidate === 'string' && (candidate.startsWith('https://') || (allowHttpLoopback && candidate.startsWith('http://')));
    const urls = [];
    for (const candidate of [data.videoUrl, data.playUrl, data.downloadUrl, data.url]) {
      if (acceptUrl(candidate)) urls.push(candidate);
    }
    if (Array.isArray(data.videoUrls)) {
      for (const u of data.videoUrls) if (acceptUrl(u)) urls.push(u);
    }
    if (Array.isArray(data.images)) {
      for (const img of data.images) {
        const u = typeof img === 'string' ? img : img?.url;
        if (acceptUrl(u)) urls.push(u);
      }
    }
    const uniqueUrls = [...new Set(urls)];
    if (!uniqueUrls.length) {
      throw Object.assign(new Error('RedFox 未解析到可用的无水印下载地址'), { status: 404, code: 'redfox_media_not_found' });
    }
    return {
      urls: uniqueUrls,
      mediaType: Array.isArray(data.images) && data.images.length && !data.videoUrl ? 'image' : 'video',
      title: data.title || null,
    };
  }
}
