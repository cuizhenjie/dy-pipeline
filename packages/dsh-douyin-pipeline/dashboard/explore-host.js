// The frame is created only for the search route. No pairing tokens or API keys cross this boundary.
export function createExploreHost({ request, login, notify, onAnalyze, desktop = false, native }) {
  const container = document.getElementById('explore-panel')
  let frame = null, epoch = 0, session = { state: 'loading', workspaceKey: '0' }
  function enter() {
    if (frame) return
    frame = document.createElement('iframe')
    frame.title = '采集助手在线探索'
    frame.className = 'explore-frame'
    frame.referrerPolicy = 'no-referrer'
    const current = frame
    let model = ''
    void request('/settings').then(result => { model = result?.llm?.enabled ? result.llm.model : '' }).catch(() => {})
    current.exploreHost = {
      session: () => session, model: () => model,
      login, notify, desktop,
      readOfficialPage: typeof native?.officialDouyinSearch === 'function' && typeof native?.cancelOfficialDouyinSearch === 'function'
        ? async (keyword, signal) => {
          signal.throwIfAborted()
          const requestId = crypto.randomUUID()
          const owner = epoch
          const cancel = () => { void Promise.resolve(native.cancelOfficialDouyinSearch(requestId)).catch(() => {}) }
          signal.addEventListener('abort', cancel, { once: true })
          try {
            const result = await native.officialDouyinSearch(keyword, requestId)
            signal.throwIfAborted()
            if (frame !== current || owner !== epoch) throw new Error('搜索会话已切换。')
            return result
          } finally { signal.removeEventListener('abort', cancel) }
        } : undefined,
      async request(operation, signal) {
        try {
          const data = await request('/explore/request', { method: 'POST', body: {
            ...operation, account: session.accountId || session.name || undefined,
          }, signal })
          return { status: 200, data }
        } catch (error) {
          if (signal?.aborted) throw error
          return { status: error.status || 503, data: { error: error.code || 'explore_failed', message: error.message } }
        }
      },
      async hotTopics({ category = 'all', refresh = false } = {}, signal) {
        const qs = new URLSearchParams()
        if (category && category !== 'all') qs.set('category', category)
        if (refresh) qs.set('refresh', '1')
        return request('/explore/hot-topics' + (qs.size ? '?' + qs : ''), { signal })
      },
      openRecord(value) {
        let url
        try { url = new URL(value) } catch { return }
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
            ['douyin.com', 'www.douyin.com', 'creator.douyin.com', 'trendinsight.oceanengine.com'].includes(url.hostname)) {
          window.open(url.href, '_blank', 'noopener,noreferrer')
        }
      },
      async archive(collectorJobId, signal) {
        const result = await request('/downloads', { method: 'POST', body: { collectorJobId }, signal })
        return result.downloads || []
      },
      async archiveState(id, signal) { return (await request('/downloads/' + encodeURIComponent(id), { signal })).download },
      analyzeRecord: typeof onAnalyze === 'function' ? record => {
        if (!record || typeof record !== 'object') return
        const rawId = typeof record.workId === 'string' ? record.workId.trim() : ''
        const workId = /^\d{5,30}$/.test(rawId) ? rawId : ''
        let url = ''
        if (typeof record.url === 'string' && record.url.trim()) {
          try {
            const parsed = new URL(record.url.trim())
            if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port &&
                ['douyin.com', 'www.douyin.com'].includes(parsed.hostname)) {
              url = parsed.href
            }
          } catch { /* ignore invalid url */ }
        }
        if (!url && workId) url = `https://www.douyin.com/video/${workId}`
        if (!workId && !url) return
        const rawStats = record.stats && typeof record.stats === 'object' ? record.stats : null
        const stats = rawStats ? {
          digg_count: Number.isFinite(rawStats.digg_count) ? rawStats.digg_count : null,
          comment_count: Number.isFinite(rawStats.comment_count) ? rawStats.comment_count : null,
          collect_count: Number.isFinite(rawStats.collect_count) ? rawStats.collect_count : null,
          share_count: Number.isFinite(rawStats.share_count) ? rawStats.share_count : null,
        } : null
        onAnalyze({
          workId,
          url,
          title: typeof record.title === 'string' ? record.title.slice(0, 500) : '',
          author: typeof record.author === 'string' ? record.author.slice(0, 120) : '',
          stats,
        })
      } : undefined,
    }
    current.src = '/douyin-pipeline/explore/index.html'
    container.replaceChildren(current)
  }
  function leave() {
    if (!frame) return
    frame.stopExplore?.()
    frame.remove()
    frame = null
  }
  return { enter, leave, update(value) {
    if (session.state !== value.state || (session.accountId || session.name) !== (value.accountId || value.name)) epoch++
    session = { ...value, workspaceKey: String(epoch) }
    frame?.setExploreSession?.(session)
  } }
}
