export const snapshot = {
  id: '12345678-1234-1234-1234-123456789012', schemaVersion: 1, title: '固定内容复盘', createdAt: '2026-11-18T06:00:00.000Z',
  filters: { source: 'all', since: '2026-11-01', until: '2026-11-18' },
  scopeNote: '首次采集区间；互动值是快照时累计值。', limitations: ['仅包含已采集数据，不代表平台全量。'],
  metrics: { works: 2, accounts: 1, internalWorks: 1, externalWorks: 2, primaryComments: 2, replies: 1,
    likes: { value: 120, knownWorks: 1, totalWorks: 2 }, platformComments: { value: 10, knownWorks: 2, totalWorks: 2 }, collections: { value: null, knownWorks: 0, totalWorks: 2 } },
  keywords: [{ word: '面部提升', works: 2 }], quality: { statuses: { success: 1, partial: 1, blocked: 0, failed: 0, unknown: 0 }, flags: [{ code: 'comments_page_budget', count: 1 }] },
  works: [{ aweme_id: '12345', url: 'https://www.douyin.com/video/12345', author_nickname: '测试账号', douyin_id: 'demo', caption: '测试内容', published_at: '2026-11-11T00:00:00Z', digg_count: 120, comment_count: 10, collect_count: null, sources: ['internal', 'external'], keywords: ['面部提升'], collection_status: 'partial', incomplete_flags: ['comments_page_budget'] }],
}
