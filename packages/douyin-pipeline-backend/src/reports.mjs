import { randomUUID } from 'node:crypto';

export const REPORT_LIMITATIONS = [
  '仅覆盖当前接口和采集预算内取得的数据，不代表抖音全量或全网声量。',
  '筛选区间按作品首次采集时间；互动量为生成快照时选中作品的最新累计值，不是期间新增互动。',
  '评论和回复数为本地已采记录数，不等于平台显示的评论量，不据此计算全量覆盖率。',
  '采集助手的展示接口可能截断长文案、长评论，并省略无平台 ID 的评论；缺失和未知不能按零解释。',
  '旧数据只能迁移仍存在的来源与关键词，已被覆盖的历史关联无法恢复。',
];

export function allWorks(db, filters = {}) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const page = db.listWorks({ ...filters, offset, limit: 500 });
    rows.push(...page);
    if (page.length < 500) break;
  }
  return rows;
}

export function createReport(db, filters = {}, title = '抖音内容复盘') {
  return db.transaction(() => {
    const works = allWorks(db, filters);
    const comments = works.flatMap(w => db.listComments(w.aweme_id));
    const measure = key => {
      const known = works.filter(w => typeof w[key] === 'number' && Number.isFinite(w[key]));
      return { value: known.length ? known.reduce((total, w) => total + w[key], 0) : null, knownWorks: known.length, totalWorks: works.length };
    };
    const keywordCounts = new Map(), flagCounts = new Map();
    const statuses = { success: 0, partial: 0, blocked: 0, failed: 0, unknown: 0 };
    for (const work of works) {
      statuses[Object.hasOwn(statuses, work.collection_status) ? work.collection_status : 'unknown']++;
      for (const word of work.keywords) keywordCounts.set(word, (keywordCounts.get(word) ?? 0) + 1);
      for (const code of work.incomplete_flags) flagCounts.set(code, (flagCounts.get(code) ?? 0) + 1);
    }
    const payload = {
      id: randomUUID(), schemaVersion: 1, metricVersion: 'collection-snapshot-v1', title,
      createdAt: db.now(), filters: { source: filters.source || 'all', since: filters.since || '', until: filters.until || '' },
      scopeNote: '按首次采集时间选定作品，在生成时冻结其最新累计互动和本地评论记录。内外归属可以重叠，总作品按ID去重。',
      limitations: REPORT_LIMITATIONS,
      metrics: {
        works: works.length, accounts: new Set(works.map(w => w.author_sec_uid).filter(Boolean)).size,
        internalWorks: works.filter(w => w.sources.includes('internal')).length,
        externalWorks: works.filter(w => w.sources.includes('external')).length,
        primaryComments: comments.filter(c => !c.parent_cid).length, replies: comments.filter(c => c.parent_cid).length,
        likes: measure('digg_count'), platformComments: measure('comment_count'), collections: measure('collect_count'),
      },
      keywords: [...keywordCounts].map(([word, count]) => ({ word, works: count })).sort((a, b) => b.works - a.works || a.word.localeCompare(b.word)),
      quality: { statuses, flags: [...flagCounts].map(([code, count]) => ({ code, count })).sort((a, b) => a.code.localeCompare(b.code)) },
      works: works.map(w => ({
        aweme_id: w.aweme_id, url: w.url, author_sec_uid: w.author_sec_uid, author_nickname: w.author_nickname,
        douyin_id: w.douyin_id, caption: w.caption, published_at: w.published_at,
        first_collected_at: w.first_collected_at, last_collected_at: w.last_collected_at,
        digg_count: w.digg_count, comment_count: w.comment_count, collect_count: w.collect_count,
        sources: w.sources, keywords: w.keywords, collection_status: w.collection_status ?? 'unknown',
        incomplete_flags: w.incomplete_flags, collection_job_id: w.collection_job_id,
      })),
    };
    db.db.prepare('INSERT INTO report_snapshots VALUES (?,?,?,?)').run(payload.id, title, payload.createdAt, JSON.stringify(payload));
    return payload;
  });
}

export function getReport(db, id) {
  const row = db.db.prepare('SELECT payload FROM report_snapshots WHERE id=?').get(id);
  return row ? JSON.parse(row.payload) : null;
}
export function listReports(db) {
  return db.db.prepare('SELECT id,title,created_at,payload FROM report_snapshots ORDER BY created_at DESC,id DESC').all().map(row => {
    const { filters } = JSON.parse(row.payload);
    return { id: row.id, title: row.title, createdAt: row.created_at, ...filters };
  });
}
/** 删除单份固定快照。只影响本机报告库，不触碰作品、评论等采集数据。 */
export function deleteReport(db, id) {
  const info = db.db.prepare('DELETE FROM report_snapshots WHERE id=?').run(id);
  return { deleted: info.changes > 0, id };
}
