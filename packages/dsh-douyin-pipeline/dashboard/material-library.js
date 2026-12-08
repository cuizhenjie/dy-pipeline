import { Modal, formatTimestamp } from './components.js'
import { bindPager, escapeHtml as esc, renderPager } from './report-view.js'

const $ = id => document.getElementById(id)
const kinds = { video: '视频', image: '图片', audio: '音频', archive: '压缩包', other: '文件' }
const statuses = { queued: '排队中', running: '下载中', completed: '已完成', failed: '下载失败' }
const icons = { video: 'film', image: 'library', audio: 'play', archive: 'download', other: 'file' }
const perPage = 24

function sizeText(value) {
  if (!Number.isFinite(value) || value < 0) return '大小未知'
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / 1024 ** 2).toFixed(1)} MiB`
}

function materialTitle(item) {
  return item.title || item.file_name || (item.work_id ? `作品 ${item.work_id}` : '未命名素材')
}

function statusLabel(item) {
  return item.status === 'completed' && !item.available ? '本地文件缺失' : statuses[item.status] || '未知状态'
}

function materialCard(item, api) {
  const label = materialTitle(item)
  const previewPath = `${api}/downloads/${encodeURIComponent(item.download_id)}/preview`
  const icon = icons[item.kind] || 'file'
  let visual = `<svg class="material-glyph" aria-hidden="true"><use href="#i-${icon}"/></svg>`
  if (item.available && item.kind === 'image') visual = `<img loading="lazy" alt="" src="${esc(previewPath)}">`
  if (item.available && item.kind === 'video') visual = `<video aria-hidden="true" muted playsinline preload="metadata" src="${esc(previewPath)}"></video><svg class="material-play" aria-hidden="true"><use href="#i-play"/></svg>`
  return `<button class="material-card" type="button" data-material-id="${esc(item.download_id)}" aria-label="查看素材：${esc(label)}">
    <span class="material-thumb">${visual}</span>
    <span class="material-copy"><strong>${esc(label)}</strong><small>${esc([item.author, kinds[item.kind] || '文件', sizeText(item.bytes)].filter(Boolean).join(' · '))}</small></span>
    <span class="material-meta"><span class="material-state">${esc(statusLabel(item))}</span><time>${esc(formatTimestamp(item.created_at))}</time></span>
  </button>`
}

export function createMaterialLibrary({ request, withBusy, announce, reportError, openConfirm, onAnalyze, onAnalyzeWork, api }) {
  const list = $('material-items')
  const pager = $('material-pager')
  const filters = $('material-filters')
  const detailDialog = Modal($('material-detail-dialog'))
  const downloadDialog = Modal($('material-download-dialog'))
  let rows = [], offset = 0, total = 0, revision = 0, query = '', selected = null

  function render() {
    $('material-count').textContent = String(total)
    list.innerHTML = rows.length ? rows.map(item => materialCard(item, api)).join('') :
      `<div class="creative-placeholder"><strong>${query ? '没有符合条件的素材' : '素材库还没有下载记录'}</strong><p>${query ? '更换搜索词或筛选条件后，再查一次。' : '点击「下载素材」，或在作品搜索里下载需要的作品。'}</p></div>`
    pager.innerHTML = total > perPage ? renderPager({ offset, total, pageSize: perPage, scope: 'materials' }) : ''
    bindPager(pager, { onPage: page => { offset = Math.max(0, Math.min(Math.ceil(total / perPage) - 1, Math.trunc(page) - 1)) * perPage; load().catch(reportError) } })
  }

  async function load() {
    const sequence = ++revision
    const params = new URLSearchParams(query)
    params.set('offset', offset)
    params.set('limit', perPage)
    const page = await request(`/materials?${params}`)
    if (sequence !== revision) return
    total = page.total
    const last = Math.max(0, Math.ceil(total / perPage) - 1) * perPage
    if (offset > last) { offset = last; return load() }
    rows = page.items || []
    render()
    if (selected && $('material-detail-dialog').open) {
      const updated = rows.find(item => item.download_id === selected.download_id)
      if (!updated) {
        detailDialog.close()
        announce('素材已移出当前结果，可在全部下载记录中查看最新状态。')
      } else if (selected.status !== updated.status || selected.available !== updated.available) {
        showDetails(updated)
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
    const metadata = [['素材类型', kinds[item.kind] || '文件'], ['状态', statusLabel(item)], ['文件大小', sizeText(item.bytes)], ['下载时间', formatTimestamp(item.created_at)], ['作者', item.author], ['作品 ID', item.work_id], ['文件名', item.file_name]]
    $('material-detail').innerHTML = `${preview ? `<div class="material-player">${preview}</div>` : ''}
      <dl class="creative-metadata">${metadata.filter(([, value]) => value).map(([name, value]) => `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
      ${item.error ? `<p class="reason">${esc(item.error)}</p>` : ''}
      <div class="card-actions">
        ${item.available ? `<a class="button" href="${url}/file" download>导出文件</a>` : ''}
        ${item.available && item.kind === 'video' ? '<button class="button primary" type="button" data-material-action="analyze">拆解此视频</button>' : ''}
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
    const layout = event.target.closest('[data-material-layout]')
    if (layout) {
      list.classList.toggle('material-list', layout.dataset.materialLayout === 'list')
      for (const button of $('view-materials').querySelectorAll('[data-material-layout]')) button.setAttribute('aria-pressed', String(button === layout))
    }
    const card = event.target.closest('[data-material-id]')
    const item = card && rows.find(row => row.download_id === card.dataset.materialId)
    if (item) showDetails(item)
  })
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
      filters.reset()
      query = ''
      offset = 0
      await load()
    })
  })
  $('material-detail').addEventListener('click', event => {
    const action = event.target.closest('[data-material-action]')?.dataset.materialAction
    const item = selected
    if (!item || !action) return
    detailDialog.close()
    if (action === 'analyze') return onAnalyze(item)
    if (action === 'analysis') return onAnalyzeWork?.(item.work_id)
    if (action === 'delete') openConfirm({
      title: '删除素材？', description: materialTitle(item), helper: '此操作会删除本机下载文件和该条下载记录。', action: '删除素材',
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
