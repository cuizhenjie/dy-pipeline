// The frame is created only for the search route. No pairing tokens or API keys cross this boundary.
export function createExploreHost({ request, login, notify, desktop = false, native }) {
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
