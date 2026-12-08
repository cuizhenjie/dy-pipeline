import { escapeHtml as esc } from './report-view.js'
import { formatTimestamp } from './components.js'
import { deriveBeats, deriveDimensions, renderBeats, renderDimensions, renderStoryboard } from './breakdown-storyboard.js'

const $ = id => document.getElementById(id)
const phases = { queued: '排队中', downloading: '正在获取视频', analyzing: '正在拆解', completed: '已完成', failed: '拆解失败' }
const busy = status => ['queued', 'downloading', 'analyzing'].includes(status)
const layers = [
  ['visual', '画面'], ['subtitles', '字幕'], ['typography', '花字'],
  ['overlays', '贴纸、表情包与画中画'], ['editing', '剪辑'], ['sound', '声音'],
]

function clock(seconds) {
  if (!Number.isFinite(seconds)) return '—'
  const tenths = Math.round(Math.max(0, seconds) * 10)
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}

function frameUrl(base, shot) {
  if (typeof shot.frame !== 'string' || !/^[\w-]+\.jpe?g$/i.test(shot.frame)) return ''
  return `${base}/assets/${encodeURIComponent(shot.frame)}`
}

function shotEvidence(value) {
  if (typeof value !== 'string' || !value.trim()) return '<span class="shot-unavailable">暂无该项分析</span>'
  const text = value.trim()
  if (text.length <= 170) return esc(text)
  const firstLine = text.split('\n', 1)[0]
  const preview = firstLine.length <= 120 ? firstLine : ''
  const remainder = preview ? text.slice(preview.length).trim() : text
  return `${esc(preview)}<details class="shot-evidence"><summary>${preview ? '查看其余内容' : '查看完整内容'}（${remainder.length} 字）</summary><p>${esc(remainder)}</p></details>`
}

export function createVideoBreakdown({ request, withBusy, reportError, showView, onAnalyzeWork, onClonePlan, api }) {
  const history = $('breakdown-history')
  const inspector = $('breakdown-inspector')
  const form = $('breakdown-form')
  let records = [], selected = null, selectedId = null, sourceItem = null
  const perPage = 15
  let offset = 0, total = 0, userRevision = 0
  let shotIndex = 0, listRevision = 0, detailRevision = 0, historyMarkup

  function renderHistory() {
    const rows = records.length ? `<div class="history-records">${records.map(item => `<button type="button" data-breakdown-id="${esc(item.id)}" aria-current="${item.id === selectedId ? 'true' : 'false'}">
      <strong>${esc(item.title || '抖音视频')}</strong><small>${esc(phases[item.status] || item.status)} · ${esc(formatTimestamp(item.createdAt))}</small></button>`).join('')}</div>` : '<p class="helper">还没有拆解记录。</p>'
    const lastPage = Math.max(1, Math.ceil(total / perPage))
    const page = Math.floor(offset / perPage) + 1
    const markup = rows + (lastPage > 1 ? `<div class="history-pages" role="group" aria-label="历史拆解分页"><button type="button" data-history-page="${page - 1}" aria-label="上一页拆解" ${page <= 1 ? 'disabled' : ''}>←</button><span>${page} / ${lastPage}</span><button type="button" data-history-page="${page + 1}" aria-label="下一页拆解" ${page >= lastPage ? 'disabled' : ''}>→</button></div>` : '')
    $('breakdown-history-count').textContent = String(total)
    if (markup !== historyMarkup) { history.innerHTML = markup; historyMarkup = markup }
  }

  function selectSource(item) {
    sourceItem = item
    form.elements.url.disabled = Boolean(item)
    $('breakdown-link-entry').hidden = Boolean(item)
    $('breakdown-material-entry').hidden = !item
    $('breakdown-source-label').hidden = Boolean(item)
    $('breakdown-material-label').hidden = !item
    $('breakdown-material-name').textContent = item ? `素材库 · ${item.title || item.file_name || '已下载视频'}` : ''
  }

  function stopClip() {
    const player = $('shot-preview')?.querySelector('video')
    if (player) { player.pause(); player.removeAttribute('src'); player.load(); player.remove() }
    const still = $('shot-preview')?.querySelector('.shot-still')
    if (still) still.hidden = false
    const toggle = $('shot-play')
    if (toggle) { toggle.textContent = '播放该镜头'; toggle.setAttribute('aria-pressed', 'false') }
  }

  function playClip() {
    const shot = selected?.report?.shots?.[shotIndex]
    const id = selected?.downloadId || selected?.report?.downloadId
    if (!shot || !id) return
    if ($('shot-preview').querySelector('video')) { stopClip(); return }
    const player = document.createElement('video')
    const hint = $('shot-play-feedback')
    hint.textContent = ''
    $('shot-preview').querySelector('.shot-still').hidden = true
    player.controls = true
    player.playsInline = true
    player.setAttribute('aria-label', `镜头 ${shotIndex + 1} 原片播放`)
    player.addEventListener('error', () => {
      if (!player.isConnected) return
      stopClip()
      hint.textContent = '无法播放本地原片，请到素材库检查文件。'
    }, { once: true })
    player.addEventListener('loadedmetadata', () => {
      if (player.isConnected && Number.isFinite(shot.start)) player.currentTime = shot.start
    }, { once: true })
    player.addEventListener('timeupdate', () => {
      if (!player.paused && Number.isFinite(shot.end) && player.currentTime >= shot.end) stopClip()
    })
    player.addEventListener('ended', stopClip, { once: true })
    player.src = `${api}/downloads/${encodeURIComponent(id)}/preview`
    $('shot-preview').appendChild(player)
    $('shot-play').setAttribute('aria-pressed', 'true')
    $('shot-play').textContent = '返回关键帧'
    player.play().catch(error => {
      if (error.name !== 'AbortError' && player.isConnected) hint.textContent = '请点播放器中的播放按钮继续。'
    })
  }

  function displayShot(index, moveTimeline = false) {
    const shots = selected?.report?.shots || []
    const shot = shots[index]
    if (!shot) return
    stopClip()
    if ($('shot-play-feedback')) $('shot-play-feedback').textContent = ''
    shotIndex = index
    const base = `${api}/breakdowns/${encodeURIComponent(selectedId)}`
    const image = frameUrl(base, shot)
    $('shot-preview').innerHTML = image ? `<img class="shot-still" src="${esc(image)}" alt="镜头 ${index + 1} 的关键帧">` : '<p class="shot-still">此镜头没有可用关键帧。</p>'
    $('shot-heading').textContent = `镜头 ${String(index + 1).padStart(2, '0')} / ${shots.length}`
    $('shot-timing').textContent = `${clock(shot.start)} – ${clock(shot.end)}`
    $('shot-layers').innerHTML = layers.map(([key, name]) => `<div><dt>${name}</dt><dd>${shotEvidence(shot[key])}</dd></div>`).join('')
    for (const button of inspector.querySelectorAll('[data-shot-index]')) {
      const active = Number(button.dataset.shotIndex) === index
      button.setAttribute('aria-pressed', String(active))
      button.tabIndex = active ? 0 : -1
      if (active && moveTimeline) {
        const strip = button.parentElement
        const rect = button.getBoundingClientRect(), bounds = strip.getBoundingClientRect()
        if (rect.left < bounds.left) strip.scrollLeft += rect.left - bounds.left - 4
        if (rect.right > bounds.right) strip.scrollLeft += rect.right - bounds.right + 4
      }
    }
    $('shot-previous').disabled = index === 0
    $('shot-next').disabled = index === shots.length - 1
  }

  function renderDetail() {
    const row = selected
    if (!row) {
      inspector.innerHTML = '<p class="creative-placeholder">粘贴作品链接开始拆解，也可以从素材库选择已下载的视频。</p>'
      return
    }
    const status = `<span class="badge ${row.status === 'failed' ? 'bad' : row.status === 'completed' ? 'ok' : 'info'}">${esc(phases[row.status] || row.status)}</span>`
    const heading = `<header class="breakdown-heading"><h3>${esc(row.title || '抖音视频')}</h3>${status}<small>${esc(formatTimestamp(row.createdAt))}</small></header>`
    if (busy(row.status)) {
      inspector.innerHTML = `${heading}<p role="status" class="creative-placeholder">${esc(phases[row.status])}。处理完成后，此处会显示逐镜头结果。</p>`
      return
    }
    if (row.status === 'failed') {
      inspector.innerHTML = `${heading}<div class="breakdown-failure"><h3>拆解未完成</h3><p>${esc(row.error || '请检查源视频和管理设置后重试。')}</p>${row.sourceUrl || row.downloadId ? '<button type="button" data-reuse-source>使用原素材重新拆解</button>' : ''}</div>`
      return
    }
    const report = row.report
    if (!report) { inspector.innerHTML = `${heading}<p class="creative-placeholder">暂无可查看的拆解报告。</p>`; return }
    const base = `${api}/breakdowns/${encodeURIComponent(row.id)}`
    const shots = Array.isArray(report.shots) ? report.shots : []
    const warnings = (report.warnings || []).map(note => `<li>${esc(note)}</li>`).join('')
    const details = [`${shots.length} 个镜头`, Number.isFinite(report.duration) ? `时长 ${clock(report.duration)}` : '', report.width && report.height ? `${report.width} × ${report.height}` : ''].filter(Boolean)
    const beats = deriveBeats(shots)
    const dimensions = deriveDimensions({ shots, beats, duration: report.duration, title: row.title })
    inspector.innerHTML = `<div class="breakdown-report-head">${heading}<div class="breakdown-summary">${details.map(item => `<span>${esc(item)}</span>`).join('')}</div><a class="button breakdown-export" download href="${esc(base)}/VIDEO.md"><svg class="icon" aria-hidden="true"><use href="#i-download"/></svg>导出拆解报告</a>${row.workId ? `<button type="button" data-analysis-breakdown="${esc(row.id)}" data-analysis-work-id="${esc(row.workId)}">作品分析</button>` : ''}${row.workId ? `<button type="button" data-clone-work="${esc(row.workId)}" data-clone-title="${esc(row.title || '抖音视频')}">克隆此视频</button>` : ''}</div>
      ${shots.length ? `<section class="shot-browser" aria-label="逐镜头分析">
      <div class="shot-player-panel"><div class="shot-heading"><h3 id="shot-heading"></h3><span id="shot-timing" class="mono"></span></div>
      <div id="shot-preview" class="shot-preview"></div>
      <div class="shot-controls"><div class="shot-navigation" role="group" aria-label="切换镜头"><button id="shot-previous" type="button" aria-label="上一个镜头"><svg class="icon" aria-hidden="true"><use href="#i-arrow-left"/></svg></button><button id="shot-next" type="button" aria-label="下一个镜头"><svg class="icon" aria-hidden="true"><use href="#i-arrow-right"/></svg></button></div>${row.downloadId || report.downloadId ? '<button id="shot-play" type="button" aria-pressed="false">播放该镜头</button>' : ''}</div>
      <small id="shot-play-feedback" role="status"></small>
      <div class="shot-strip" role="group" aria-label="选择镜头">${shots.map((shot, index) => {
        const frame = frameUrl(base, shot)
        return `<button data-shot-index="${index}" type="button" aria-label="镜头 ${index + 1}，${clock(shot.start)} 至 ${clock(shot.end)}">${frame ? `<img loading="lazy" src="${esc(frame)}" alt="">` : ''}<span>${String(index + 1).padStart(2, '0')} · ${clock(shot.start)}</span></button>`
      }).join('')}</div></div>
      <div class="shot-analysis-panel"><h3>六维分析</h3><dl id="shot-layers" class="shot-layers"></dl></div></section>` : '<p class="creative-placeholder">报告中没有可展示的镜头。</p>'}
      ${shots.length ? `${renderBeats(beats, { base })}${renderStoryboard(shots, { base })}${renderDimensions(dimensions)}` : ''}
      ${warnings ? `<details class="breakdown-coverage"><summary>分析范围与提示（${report.warnings.length}）</summary><ul>${warnings}</ul></details>` : ''}`
    if (shots.length) displayShot(Math.min(shotIndex, shots.length - 1))
  }

  async function selectRecord(id) {
    stopClip()
    const token = ++detailRevision
    selectedId = id
    selected = null
    shotIndex = 0
    renderHistory()
    inspector.innerHTML = '<p class="creative-placeholder" role="status">正在读取拆解记录…</p>'
    try {
      const { breakdown } = await request(`/breakdowns/${encodeURIComponent(id)}`)
      if (token !== detailRevision) return
      selected = breakdown
      renderDetail()
    } catch (error) {
      if (token !== detailRevision) return
      inspector.innerHTML = '<p class="creative-placeholder">拆解记录暂时无法读取，请刷新或重新选择记录。</p>'
      throw error
    }
  }

  async function refreshRecords(force, selectOnPage = false) {
    const token = ++listRevision
    const result = await request(`/breakdowns?limit=${perPage}&offset=${offset}`)
    if (token !== listRevision) return
    records = result.items || []
    total = result.total ?? records.length
    const last = Math.max(0, Math.ceil(total / perPage) - 1) * perPage
    if (offset > last) { offset = last; return refreshRecords(force, selectOnPage) }
    const selectedSummary = records.find(item => item.id === selectedId)
    renderHistory()
    if (!records.length) { detailRevision++; selected = null; selectedId = null; renderDetail(); return }
    if (!selectedSummary) {
      if (!selectedId || selectOnPage) return selectRecord(records[0].id)
      // 新记录可能将正在编辑的记录挤出当前页。只有用户主动翻页才切换选择。
      if (force || busy(selected?.status)) return selectRecord(selectedId)
      return
    }
    if (!selected || force || selectedSummary.status !== selected.status) return selectRecord(selectedSummary.id)
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    const intent = userRevision
    withBusy(event.submitter, async () => {
      const source = sourceItem ? { downloadId: sourceItem.download_id } : { url: form.elements.url.value.trim() }
      const { breakdown } = await request('/breakdowns', { method: 'POST', body: { ...source, useVision: form.elements.useVision.checked } })
      if (intent !== userRevision) {
        if (!$('view-breakdowns').hidden) await refreshRecords(false)
        return
      }
      stopClip()
      listRevision++
      detailRevision++
      offset = 0
      selectedId = breakdown.id
      selected = breakdown
      shotIndex = 0
      records = [breakdown, ...records.filter(item => item.id !== selectedId)]
      renderHistory()
      renderDetail()
      if (form.elements.url.value.trim() === source.url) form.elements.url.value = ''
      await refreshRecords(false)
    })
  })
  $('breakdown-use-link').addEventListener('click', () => { selectSource(null); form.elements.url.focus() })
  history.addEventListener('click', event => {
    const pageButton = event.target.closest('[data-history-page]')
    if (pageButton) {
      userRevision++
      offset = (Number(pageButton.dataset.historyPage) - 1) * perPage
      refreshRecords(false, true).catch(reportError)
      return
    }
    const button = event.target.closest('[data-breakdown-id]')
    if (button) {
      const panel = $('breakdown-history-panel')
      panel.open = false
      panel.querySelector('summary').focus()
      userRevision++
      selectRecord(button.dataset.breakdownId).catch(reportError)
    }
  })
  inspector.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    if (button.id === 'shot-play') { playClip(); return }
    if (button.hasAttribute('data-analysis-breakdown')) {
      return onAnalyzeWork?.(button.dataset.analysisWorkId || selected?.workId || '', button.dataset.analysisBreakdown)
    }
    if (button.hasAttribute('data-shot-jump')) return displayShot(Number(button.dataset.shotJump), true)
    if (button.hasAttribute('data-clone-work')) return onClonePlan?.({ workId: button.dataset.cloneWork, workTitle: button.dataset.cloneTitle })
    if (button.id === 'shot-previous') displayShot(shotIndex - 1, true)
    if (button.id === 'shot-next') displayShot(shotIndex + 1, true)
    if (button.hasAttribute('data-shot-index')) displayShot(Number(button.dataset.shotIndex), true)
    if (button.hasAttribute('data-reuse-source')) {
      userRevision++
      form.elements.url.value = selected.sourceUrl || ''
      selectSource(selected.downloadId ? { download_id: selected.downloadId, title: selected.title } : null)
      form.querySelector('[type="submit"]').focus()
    }
  })
  inspector.addEventListener('keydown', event => {
    if (!event.target.closest('[data-shot-index]')) return
    const last = selected.report.shots.length - 1
    const next = { ArrowLeft: Math.max(0, shotIndex - 1), ArrowRight: Math.min(last, shotIndex + 1), Home: 0, End: last }[event.key]
    if (next === undefined) return
    event.preventDefault()
    displayShot(next, true)
    inspector.querySelector(`[data-shot-index="${next}"]`).focus({ preventScroll: true })
  })
  inspector.addEventListener('error', event => {
    const image = event.target
    if (!(image instanceof HTMLImageElement)) return
    if (image.classList.contains('shot-still')) {
      const fallback = document.createElement('p')
      fallback.className = 'shot-still'
      fallback.hidden = image.hidden
      fallback.textContent = '关键帧文件无法读取。'
      image.replaceWith(fallback)
    } else if (image.closest('.shot-strip')) {
      image.hidden = true
    }
  }, true)
  return {
    load: () => refreshRecords(true),
    poll: () => refreshRecords(false),
    isActive: () => busy(selected?.status) || records.some(item => busy(item.status)),
    fromMaterial(item) { selectSource(item); showView('breakdowns') },
    leave() { stopClip(); userRevision++; listRevision++; detailRevision++ },
  }
}
