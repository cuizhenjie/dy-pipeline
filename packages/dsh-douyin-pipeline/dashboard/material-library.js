import { LoadingState, Modal, formatTimestamp } from './components.js'
import { bindPager, escapeHtml as esc, renderPager } from './report-view.js'

const $ = id => document.getElementById(id)
const kinds = { video: '视频', image: '图片', audio: '音频', archive: '压缩包', other: '文件' }
const statuses = { queued: '排队中', running: '处理中', completed: '已完成', failed: '失败' }
const rightsLabels = { owned: '自有素材', licensed: '已获授权', reference: '仅供参考' }
const materialCredit = item => item.author || ({ creator_upload: '本地导入', creator_render: '品牌成片' }[item.channel] || '未知创作者')
const icons = { video: 'film', image: 'library', audio: 'play', archive: 'download', other: 'file' }
const perPage = 24

function sizeText(value) {
  if (!Number.isFinite(value) || value < 0) return '大小未知'
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / 1024 ** 2).toFixed(1)} MiB`
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const rounded = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(rounded / 60)
  return `${minutes}:${String(rounded % 60).padStart(2, '0')}`
}

function formatCompactCount(value) {
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatShortDate(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return date.getFullYear() === new Date().getFullYear() ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`
}

function materialTitle(item) {
  return item.title || item.file_name || (item.work_id ? `作品 ${item.work_id}` : '未命名素材')
}

function statusLabel(item) {
  return item.status === 'completed' && !item.available ? '本地文件缺失' : statuses[item.status] || '未知状态'
}

function statusToneClass(item) {
  if (item.status === 'failed' || (item.status === 'completed' && !item.available)) return ' is-bad'
  if (item.status === 'queued' || item.status === 'running') return ' is-warn'
  return ''
}

function thumbVisual(item, api, { compact = false } = {}) {
  const previewPath = `${api}/downloads/${encodeURIComponent(item.download_id)}/preview`
  const icon = icons[item.kind] || 'file'
  if (item.available && item.kind === 'image') return { hasMedia: true, html: `<img loading="lazy" alt="" src="${esc(previewPath)}">` }
  if (item.available && item.kind === 'video') return { hasMedia: true, html: `<video aria-hidden="true" muted playsinline preload="metadata" src="${esc(previewPath)}"></video>` }
  return {
    hasMedia: false,
    html: `<span class="material-fallback-icon${compact ? ' is-compact' : ''}"><svg class="material-glyph" aria-hidden="true"><use href="#i-${icon}"/></svg></span>`,
  }
}

function materialTile(item, api) {
  const label = materialTitle(item)
  const fileHref = `${api}/downloads/${encodeURIComponent(item.download_id)}/file`
  const visual = thumbVisual(item, api)
  const duration = formatDuration(item.duration_seconds)
  const rightStamp = duration || (Number.isFinite(item.bytes) && item.bytes >= 0 ? sizeText(item.bytes) : '')
  const abnormal = !(item.status === 'completed' && item.available)
  const leftStamp = abnormal ? statusLabel(item) : (kinds[item.kind] || '文件')
  const playLabel = formatCompactCount(item.play_count) || (Number.isFinite(item.bytes) && item.bytes >= 0 ? sizeText(item.bytes) : '记录')
  const active = item.status === 'queued' || item.status === 'running'
  const secondaryAction = item.available
    ? `<a class="material-tile-action" href="${esc(fileHref)}" download>导出</a>`
    : (item.work_id ? '<button type="button" class="material-tile-action" data-tile-action="analysis">分析</button>' : '')

  return `<article class="material-tile" data-material-id="${esc(item.download_id)}">
    <div class="material-cover${visual.hasMedia ? '' : ' is-fallback'}">
      ${visual.html}
      <div class="material-top-meta">
        <span class="material-stamp${abnormal ? statusToneClass(item) : ''}">${esc(leftStamp)}</span>
        ${rightStamp ? `<span class="material-stamp">${esc(rightStamp)}</span>` : ''}
      </div>
      <div class="material-bottom-meta">
        ${active ? '<div class="material-progress-track"><div class="material-progress-fill"></div></div>' : ''}
        <div class="material-play-pill"><svg class="material-pill-icon" aria-hidden="true"><use href="#i-play"/></svg><span>${esc(playLabel)}</span></div>
      </div>
      <div class="material-hover-overlay">
        <button type="button" class="material-play-btn" data-tile-action="preview" aria-label="预览素材：${esc(label)}"><svg class="icon" aria-hidden="true"><use href="#i-play"/></svg></button>
        <div class="material-tile-actions">
          <button type="button" class="material-tile-action" data-tile-action="preview">预览</button>
          ${item.available && item.kind === 'video' ? '<button type="button" class="material-tile-action" data-tile-action="analyze">AI 拆解</button>' : ''}
          ${secondaryAction}
        </div>
      </div>
    </div>
    <button type="button" class="material-tile-copy" data-tile-action="preview" aria-label="查看素材：${esc(label)}">
      <strong class="material-tile-title">${esc(label)}</strong>
      <span class="material-tile-meta">
        <span class="material-tile-author">${esc(materialCredit(item))}</span>
        <time class="material-tile-date">${esc(formatShortDate(item.created_at) || formatTimestamp(item.created_at))}</time>
      </span>
    </button>
  </article>`
}

function materialRow(item, api) {
  const label = materialTitle(item)
  const visual = thumbVisual(item, api, { compact: true })
  const duration = formatDuration(item.duration_seconds)
  const dateText = formatShortDate(item.created_at) || formatTimestamp(item.created_at)
  const abnormal = !(item.status === 'completed' && item.available)
  return `<div class="material-row-wrap" data-material-id="${esc(item.download_id)}">
    <button type="button" class="material-row-main" data-tile-action="preview" aria-label="查看素材：${esc(label)}">
      <span class="material-row-thumb${visual.hasMedia ? '' : ' is-fallback'}">${visual.html}</span>
      <span class="material-row-copy">
        <strong class="material-row-title">${esc(label)}</strong>
        <span class="material-row-author">${esc(materialCredit(item))}</span>
        <span class="material-row-meta">
          ${dateText ? `<time>${esc(dateText)}</time>` : ''}
          ${duration ? `<span>${esc(duration)}</span>` : ''}
          <span>${esc(kinds[item.kind] || '文件')}</span>
          <span>${esc(sizeText(item.bytes))}</span>
          <span class="material-row-state${abnormal ? statusToneClass(item) : ''}">${esc(statusLabel(item))}</span>
        </span>
      </span>
    </button>
    ${item.available && item.kind === 'video' ? '<button type="button" class="material-row-analyze" data-tile-action="analyze" aria-label="AI 爆款拆解"><svg class="icon" aria-hidden="true"><use href="#i-sparkles"/></svg><span>AI 拆解</span></button>' : ''}
    <button type="button" class="material-row-open" data-tile-action="preview" aria-label="查看素材详情"><svg class="icon" aria-hidden="true"><use href="#i-arrow-right"/></svg></button>
  </div>`
}

function emptyState(hasQuery) {
  return `<div class="material-empty">
    <div class="material-empty-icon"><svg class="icon" aria-hidden="true"><use href="#i-${hasQuery ? 'search' : 'film'}"/></svg></div>
    <strong class="material-empty-title">${hasQuery ? '没有符合条件的素材' : '还没有素材'}</strong>
    <p class="material-empty-detail">${hasQuery ? '更换搜索词或筛选条件后，再试一次。' : '可以导入自有素材、制作图卡，或下载作品作为参考。'}</p>
    ${hasQuery
      ? '<button type="button" class="material-empty-btn" data-material-clear>清空筛选</button>'
      : '<button type="button" class="material-empty-btn" data-material-open-download>下载素材</button>'}
  </div>`
}

export function createMaterialLibrary({ onCreate, request, withBusy, announce, reportError, openConfirm, onAnalyze, onAnalyzeWork, api }) {
  const list = $('material-items')
  const pager = $('material-pager')
  const filters = $('material-filters')
  const kindTabs = $('material-kind-tabs')
  const filterHint = $('material-filter-hint')
  const detailDialog = Modal($('material-detail-dialog'))
  const downloadDialog = Modal($('material-download-dialog'))
  let rows = [], offset = 0, total = 0, revision = 0, query = '', selected = null, layout = 'grid', counts = null

  function syncKindTabs() {
    const activeKind = filters?.elements?.kind?.value || 'all'
    for (const tab of kindTabs?.querySelectorAll?.('[data-material-kind]') || []) {
      const match = tab.dataset.materialKind === activeKind
      tab.setAttribute('aria-selected', String(match))
    }
    if (counts) {
      for (const badge of kindTabs?.querySelectorAll?.('[data-kind-count]') || []) {
        const key = badge.dataset.kindCount
        if (key in counts) badge.textContent = String(counts[key] ?? 0)
      }
    }
  }

  function syncFilterHint() {
    if (!filterHint) return
    const q = filters?.elements?.q?.value?.trim() || ''
    const kind = filters?.elements?.kind?.value || 'all'
    const status = filters?.elements?.status?.value || 'all'
    const parts = []
    if (kind !== 'all') parts.push(`类型：${kinds[kind] || kind}`)
    if (status !== 'all') parts.push(`状态：${statuses[status] || status}`)
    if (q) parts.push(`关键词「${q}」`)
    filterHint.textContent = parts.length ? ` · 当前筛选：${parts.join(' · ')}` : ''
  }

  function render() {
    $('material-count').textContent = String(total)
    syncKindTabs()
    syncFilterHint()
    list.classList?.toggle('material-list', layout === 'list')
    list.innerHTML = rows.length
      ? rows.map(item => (layout === 'list' ? materialRow(item, api) : materialTile(item, api))).join('')
      : emptyState(Boolean(query))
    pager.innerHTML = total > perPage ? renderPager({ offset, total, pageSize: perPage, scope: 'materials' }) : ''
    bindPager(pager, { onPage: page => { offset = Math.max(0, Math.min(Math.ceil(total / perPage) - 1, Math.trunc(page) - 1)) * perPage; load().catch(reportError) } })
  }

  async function load() {
    const sequence = ++revision
    list.setAttribute?.('aria-busy', 'true')
    if (rows.length) list.classList?.add('is-loading-list')
    else list.innerHTML = LoadingState('正在读取素材库…', '正在加载本地素材与预览缩略图。')
    const params = new URLSearchParams(query)
    params.set('offset', offset)
    params.set('limit', perPage)
    try {
      const page = await request(`/materials?${params}`)
      if (sequence !== revision) return
      total = page.total
      counts = page.counts || null
      const last = Math.max(0, Math.ceil(total / perPage) - 1) * perPage
      if (offset > last) { offset = last; return load() }
      rows = page.items || []
      render()
      if (selected && $('material-detail-dialog').open) {
        const updated = rows.find(item => item.download_id === selected.download_id)
        if (!updated) {
          detailDialog.close()
          announce('素材已移出当前结果，可在全部素材中查看最新状态。')
        } else if (selected.status !== updated.status || selected.available !== updated.available) {
          showDetails(updated)
        }
      }
    } finally {
      if (sequence === revision) {
        list.removeAttribute?.('aria-busy')
        list.classList?.remove('is-loading-list')
      }
    }
  }

  function selectFilters() {
    const next = new URLSearchParams()
    for (const [key, value] of new FormData(filters)) {
      if (value.trim() && (key === 'q' || value !== 'all')) next.set(key, value.trim())
    }
    query = next.toString()
    offset = 0
    load().catch(reportError)
  }

  function resetFilters() {
    filters.reset?.()
    if (filters.elements?.q) filters.elements.q.value = ''
    if (filters.elements?.kind) filters.elements.kind.value = 'all'
    if (filters.elements?.status) filters.elements.status.value = 'all'
    query = ''
    offset = 0
    return load()
  }

  function showDetails(item) {
    selected = item
    const url = esc(`${api}/downloads/${encodeURIComponent(item.download_id)}`)
    let preview = ''
    if (item.available) {
      if (item.kind === 'video') preview = `<video controls playsinline preload="metadata" src="${url}/preview" aria-label="素材视频预览"></video>`
      if (item.kind === 'audio') preview = `<audio controls preload="metadata" src="${url}/preview" aria-label="素材音频预览"></audio>`
      if (item.kind === 'image') preview = `<img alt="${esc(materialTitle(item))}" src="${url}/preview">`
    }
    $('material-detail-title').textContent = materialTitle(item)
    const metadata = [['素材类型', kinds[item.kind] || '文件'], ['状态', statusLabel(item)], ['文件大小', sizeText(item.bytes)], ['入库时间', formatTimestamp(item.created_at)], ['使用权限', rightsLabels[item.rights] || '仅供参考'], ['标签', item.tags?.join('、')], ['作者', item.author], ['作品 ID', item.work_id], ['文件名', item.file_name]]
    $('material-detail').innerHTML = `${preview ? `<div class="material-player">${preview}</div>` : ''}
      <dl class="creative-metadata">${metadata.filter(([, value]) => value).map(([name, value]) => `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
      ${item.error ? `<p class="reason">${esc(item.error)}</p>` : ''}
      <div class="card-actions">
        ${item.available && ['image', 'video', 'audio'].includes(item.kind) ? '<button type="button" class="button" data-material-action="create">管理并使用</button>' : ''}
        ${item.available ? `<a class="button" href="${url}/file" download>导出文件</a>` : ''}
        ${item.available && item.kind === 'video' ? '<button class="button primary" type="button" data-material-action="analyze">AI 爆款拆解</button>' : ''}
        ${item.work_id ? '<button class="button" type="button" data-material-action="hook">Hook 拆解</button>' : ''}
        ${item.work_id ? '<button class="button" type="button" data-material-action="analysis">作品分析</button>' : ''}
        ${['completed', 'failed'].includes(item.status) ? '<button type="button" class="danger" data-material-action="delete">删除素材</button>' : ''}
      </div>`
    if (!$('material-detail-dialog').open) detailDialog.show()
  }

  async function enqueue(target) {
    await request('/downloads', { method: 'POST', body: { ...target } })
    announce('下载已排队，可在素材库查看进度。')
  }

  filters.addEventListener('submit', event => { event.preventDefault(); selectFilters() })
  filters.addEventListener('change', event => { if (event.target.tagName === 'SELECT') selectFilters() })
  $('view-materials').addEventListener('click', event => {
    const kindTab = event.target.closest?.('[data-material-kind]')
    if (kindTab) {
      if (filters.elements?.kind) filters.elements.kind.value = kindTab.dataset.materialKind
      syncKindTabs()
      selectFilters()
      return
    }
    const layoutButton = event.target.closest?.('[data-material-layout]')
    if (layoutButton) {
      layout = layoutButton.dataset.materialLayout === 'list' ? 'list' : 'grid'
      for (const button of $('view-materials').querySelectorAll('[data-material-layout]')) {
        const pressed = button === layoutButton
        button.setAttribute('aria-pressed', String(pressed))
        button.setAttribute('aria-selected', String(pressed))
      }
      render()
      return
    }
    if (event.target.closest?.('[data-material-clear]')) {
      void resetFilters().catch(reportError)
      return
    }
    if (event.target.closest?.('[data-material-open-download]')) {
      $('material-download-error').hidden = true
      downloadDialog.show()
      return
    }
    if (event.target.closest?.('a[download]')) return
    const actionButton = event.target.closest?.('[data-tile-action]')
    const card = event.target.closest?.('[data-material-id]')
    const item = card && rows.find(row => row.download_id === card.dataset.materialId)
    if (!item) return
    const action = actionButton?.dataset.tileAction || 'preview'
    if (action === 'analyze') return onAnalyze?.(item, 'ai_viral')
    if (action === 'analysis') return onAnalyzeWork?.(item.work_id)
    showDetails(item)
  })
  $('creator-media')?.addEventListener('click', () => onCreate({ tab: 'media' }))
  $('material-add').addEventListener('click', () => { $('material-download-error').hidden = true; downloadDialog.show() })
  $('material-download-close').addEventListener('click', () => downloadDialog.close())
  $('material-detail-close').addEventListener('click', () => detailDialog.close())
  $('material-detail-dialog').addEventListener('close', () => { selected = null; $('material-detail').replaceChildren() })
  $('material-download-form').addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    const target = form.elements.target.value.trim()
    withBusy(event.submitter, async () => {
      downloadDialog.setBusy(true)
      try {
        await enqueue(/^\d{5,30}$/.test(target) ? { workId: target } : { url: target })
      } catch (error) {
        $('material-download-error').textContent = error.message
        $('material-download-error').hidden = false
        return
      } finally { downloadDialog.setBusy(false) }
      form.reset()
      downloadDialog.close()
      await resetFilters()
    })
  })
  $('material-detail').addEventListener('click', event => {
    const action = event.target.closest('[data-material-action]')?.dataset.materialAction
    const item = selected
    if (!item || !action) return
    detailDialog.close()
    if (action === 'create') return onCreate({ materialId: item.download_id, tab: 'media' })
    if (action === 'analyze') return onAnalyze(item, 'ai_viral')
    if (action === 'hook') return onAnalyze?.(item, 'hook')
    if (action === 'analysis') return onAnalyzeWork?.(item.work_id)
    if (action === 'delete') openConfirm({
      title: '删除素材？', description: materialTitle(item), helper: '将删除素材库中的文件和记录。已被项目使用的素材须先在项目中移除。', action: '删除素材',
      flow: async () => {
        await request(`/downloads/${encodeURIComponent(item.download_id)}`, { method: 'DELETE' })
        await load()
        announce('素材已删除。')
      },
    })
  })
  // 作品库下载完的视频就在素材库里：按作品 ID 聚焦到那一条，方便确认是否真的归入。
  function focusWork(workId) {
    // 按作品 ID 精确定位：搜索词写进筛选框，类型与状态回到「全部」，
    // 避免残留筛选把这条素材藏掉，也让页面显示与实际查询一致。
    filters.elements.q.value = String(workId)
    for (const name of ['kind', 'status']) {
      const field = filters.elements[name]
      if (field) field.value = 'all'
    }
    syncKindTabs()
    query = `q=${encodeURIComponent(String(workId))}`
    offset = 0
    return load()
  }

  return {
    load, enqueue, focusWork,
    isDownloading: () => rows.some(item => ['queued', 'running'].includes(item.status)),
    dispose() { revision++; downloadDialog.dispose(); detailDialog.dispose() },
  }
}
