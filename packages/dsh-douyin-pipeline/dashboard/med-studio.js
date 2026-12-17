import { escapeHtml as esc, renderPager, bindPager } from './report-view.js'
import { createStudioWorkflow } from './studio-workflow.js'
import { EmptyState, Table, setDisabled } from './components.js'

const $ = id => document.getElementById(id)
export function createMedStudio({ request, withBusy, announce, reportError, showView }) {
  let soyoungItems = []
  const selectedSlugs = new Set()

  const pageSize = 10
  let catalogOffset = 0, catalogTotal = 0, catalogRevision = 0
  let catalogFilters = ''

  function updateSelection() {
    const selectedOnPage = soyoungItems.filter(item => selectedSlugs.has(item.slug)).length
    const toggle = $('soyoung-select-all')
    toggle.checked = soyoungItems.length > 0 && selectedOnPage === soyoungItems.length
    toggle.indeterminate = selectedOnPage > 0 && selectedOnPage < soyoungItems.length
    toggle.disabled = soyoungItems.length === 0
    $('soyoung-summary').textContent = `共匹配 ${catalogTotal} 个词条 · 已勾选 ${selectedSlugs.size} 个`
    for (const id of ['soyoung-seed-only', 'soyoung-seed-search']) setDisabled($(id), selectedSlugs.size === 0)
  }

  async function loadSoyoung(offset = catalogOffset, filters = catalogFilters) {
    const revision = ++catalogRevision
    const params = new URLSearchParams(filters)
    params.set('limit', pageSize)
    params.set('offset', offset)
    const result = await request(`/soyoung/items?${params}`)
    if (revision !== catalogRevision) return
    if (!Number.isSafeInteger(result.total)) throw new Error('当前管道服务不支持词库分页，请更新并重启管道服务。')
    const lastOffset = Math.max(0, Math.ceil(result.total / pageSize) - 1) * pageSize
    if (offset > lastOffset) return loadSoyoung(lastOffset, filters)
    if (filters !== catalogFilters) selectedSlugs.clear()
    catalogFilters = filters
    catalogTotal = result.total
    catalogOffset = offset
    soyoungItems = result.items
    const pager = $('soyoung-pagination')
    pager.innerHTML = renderPager({ offset, total: catalogTotal, pageSize, scope: 'soyoung' })
    bindPager(pager, { onPage: page => {
      const next = Math.min(lastOffset, (Math.max(1, Math.trunc(page)) - 1) * pageSize)
      loadSoyoung(next).catch(reportError)
    } })
    updateSelection()
    Table($('soyoung-rows'), soyoungItems.length ? soyoungItems.map(item => {
      const checked = selectedSlugs.has(item.slug) ? 'checked' : ''
      const words = item.fission_keywords || item.search_keywords || []
      return `<tr>
        <td><label class="check-hit"><input type="checkbox" data-soyoung-check="${esc(item.slug)}" aria-label="选择 ${esc(item.name)}" ${checked}></label></td>
        <td><strong>${esc(item.name)}</strong><small>${item.kind === 'product' ? '医美产品' : '医美项目'} · ${esc(item.origin)}</small>${item.summary ? `<p class="helper clamp-2" title="${esc(item.summary)}">${esc(item.summary)}</p>` : ''}</td>
        <td><span class="tag">${esc(item.category)}</span><small>${esc((item.brands || []).join(' / ') || '通用项目')}</small></td>
        <td><div class="tags">${(item.pain_points || []).map(p => `<span class="tag">${esc(p)}</span>`).join('')}</div></td>
        <td><div class="tags">${words.slice(0, 5).map(w => `<span class="tag">${esc(w)}</span>`).join('')}</div></td>
        <td><div class="cell-actions"><button type="button" data-soyoung-seed-one="${esc(item.slug)}">裂变入库</button><button type="button" data-soyoung-search-one="${esc(item.slug)}">立即搜抖音</button></div></td>
      </tr>`
    }).join('') : EmptyState('没有匹配的词条，请调整筛选条件。', { columns: 6 }))
  }

  $('soyoung-filter')?.addEventListener('submit', event => {
    event.preventDefault()
    const query = new URLSearchParams()
    for (const [key, value] of new FormData(event.currentTarget)) {
      const text = String(value).trim()
      if (text && text !== 'all') query.set(key, text)
    }
    withBusy(event.submitter, () => loadSoyoung(0, query.toString()))
  })

  $('soyoung-select-all')?.addEventListener('change', event => {
    const checked = event.currentTarget.checked
    for (const input of $('soyoung-rows').querySelectorAll('[data-soyoung-check]')) {
      input.checked = checked
      if (checked) selectedSlugs.add(input.dataset.soyoungCheck)
      else selectedSlugs.delete(input.dataset.soyoungCheck)
    }
    updateSelection()
  })

  async function seedSelected(autoSearch) {
    if (!selectedSlugs.size) throw new Error('请先勾选至少一个医美项目或产品词条。')
    const res = await request('/soyoung/seed-keywords', {
      method: 'POST',
      body: { slugs: [...selectedSlugs], autoSearch },
    })
    announce(autoSearch
      ? `已将 ${res.insertedCount} 个裂变词入库，并提交 ${res.search?.jobs?.length || 0} 个抖音关键词搜索任务。`
      : `已将 ${res.insertedCount} 个裂变搜索词写入关键词配置。`)
    if (autoSearch) showView('tasks')
  }

  $('soyoung-seed-only')?.addEventListener('click', event => withBusy(event.currentTarget, () => seedSelected(false)))
  $('soyoung-seed-search')?.addEventListener('click', event => withBusy(event.currentTarget, () => seedSelected(true)))

  document.addEventListener('change', event => {
    const check = event.target.closest('input[data-soyoung-check]')
    if (!check) return
    const slug = check.dataset.soyoungCheck
    if (check.checked) selectedSlugs.add(slug)
    else selectedSlugs.delete(slug)
    updateSelection()
  })

  document.addEventListener('click', event => {
    const btn = event.target.closest('button[data-soyoung-seed-one],button[data-soyoung-search-one]')
    if (!btn) return
    if (btn.dataset.soyoungSeedOne) {
      return withBusy(btn, async () => {
        const res = await request('/soyoung/seed-keywords', { method: 'POST', body: { slugs: [btn.dataset.soyoungSeedOne], autoSearch: false } })
        announce(`已写入 ${res.insertedCount} 个搜索词到关键词配置。`)
      })
    }
    if (btn.dataset.soyoungSearchOne) {
      return withBusy(btn, async () => {
        const res = await request('/soyoung/seed-keywords', { method: 'POST', body: { slugs: [btn.dataset.soyoungSearchOne], autoSearch: true } })
        announce(`已写入 ${res.insertedCount} 个词条并提交 ${res.search?.jobs?.length || 0} 个抖音搜索任务。`)
        showView('tasks')
      })
    }
  })

  return {
    loadSoyoung,
    ...createStudioWorkflow({ request, withBusy, announce, showView }),
  }
}
