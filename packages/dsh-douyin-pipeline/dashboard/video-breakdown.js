import { bindPager, escapeHtml as esc, renderPager } from './report-view.js'
import { EmptyState, LoadingState, Table, formatTimestamp } from './components.js'
import { deriveBeats, deriveDimensions, renderBeats, renderCutRhythmBar, renderDimensions, renderStoryboard } from './breakdown-storyboard.js'
import { renderBlueprintDetail } from './studio-workflow.js'

const $ = id => document.getElementById(id)
const phases = { queued: '排队中', downloading: '正在获取视频', analyzing: '正在拆解', completed: '已完成', failed: '拆解失败' }
const busy = status => ['queued', 'downloading', 'analyzing'].includes(status)
const layers = [
  ['visual', '画面'], ['subtitles', '字幕'], ['typography', '花字'],
  ['overlays', '贴纸、表情包与画中画'], ['editing', '剪辑'], ['sound', '声音'],
]
const VIRAL_STEPS = ['任务排队', '获取视频素材', '抽帧与镜头分析', '生成拆解报告']
const STAGE_BY_STATUS = {
  queued: { step: 0, progressStage: 'queued', title: '正在排队等待拆解…', detail: '任务已提交，将在队列就绪后开始处理视频。' },
  downloading: { step: 1, progressStage: 'downloading', title: '正在获取本地视频素材…', detail: '正在核对或下载无水印视频文件，以便进行逐镜抽帧。' },
  analyzing: { step: 2, progressStage: 'analyzing', title: '正在执行 AI 爆款拆解…', detail: '正在切分镜头、提取关键帧与 5-beat / 8 维结构分析。' },
}
const BACK_LABEL = { overview: '返回自媒体工作台', list: '返回拆解列表', materials: '返回素材库', worklist: '返回作品列表', works: '返回作品搜索' }
const METHOD_LABELS = {
  ai_vision: { badge: 'AI 爆款拆解 · AI 视觉', cls: 'is-vision', sub: '视听抽帧 + 视觉大模型看图' },
  video_local: { badge: 'AI 爆款拆解 · 本地抽帧', cls: 'is-viral', sub: '镜头切分 + 5-beat + 8 维拆解' },
  hook_lab: { badge: 'Hook 拆解 · 黄金 3 秒', cls: 'is-hook', sub: '开场心理学 + 评论痛点 + 5 条改写' },
}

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

function methodMeta(item) {
  if (item?.recordType === 'hook' || item?.method === 'hook_lab') return METHOD_LABELS.hook_lab
  if (item?.useVision || item?.method === 'ai_vision') return METHOD_LABELS.ai_vision
  return METHOD_LABELS.video_local
}

function statusPill(item) {
  if (item?.recordType === 'hook') {
    const warn = item.complianceStatus === 'warning'
    return `<span class="badge ${warn ? 'warn' : 'ok'}">${warn ? '已完成（含合规提醒）' : '已完成'}</span>`
  }
  const active = busy(item?.status)
  const tone = item?.status === 'failed' ? 'bad' : item?.status === 'completed' ? 'ok' : 'info'
  return `<span class="badge ${tone}${active ? ' status-pulse' : ''}">${esc(phases[item?.status] || item?.status || '未知')}</span>`
}

function formatElapsed(iso) {
  const started = iso ? new Date(iso).getTime() : NaN
  if (!Number.isFinite(started)) return ''
  const sec = Math.max(0, Math.floor((Date.now() - started) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `已耗时 ${m} 分 ${String(s).padStart(2, '0')} 秒` : `已耗时 ${s} 秒`
}

function num(value) {
  return value == null ? '未获取' : Number(value).toLocaleString('zh-CN')
}

export function createVideoBreakdown({ onCreate, request, withBusy, announce, reportError, showView, onAnalyzeWork, onClonePlan, onBenchmarkAdd, onUseHookForPlan, api }) {
  const listStage = $('breakdown-list-stage')
  const detailStage = $('breakdown-detail-stage')
  const listRows = $('breakdown-list-rows')
  const listPager = $('breakdown-list-pager')
  const listSummary = $('breakdown-list-summary')
  const methodTabs = $('breakdown-method-tabs')
  const methodBanner = $('breakdown-method-banner')
  const subjectCard = $('breakdown-subject-card')
  const detailTabs = $('breakdown-detail-tabs')
  const viralPane = $('breakdown-pane-viral')
  const hookPane = $('breakdown-pane-hook')
  const inspector = $('breakdown-inspector')
  const hookInspector = $('breakdown-hook-inspector')
  const viralVersionsBox = $('breakdown-item-versions')
  const hookVersionsBox = $('breakdown-hook-versions')
  const form = $('breakdown-form')
  const hookForm = $('breakdown-hook-form')

  const perPage = 12
  let stage = 'list'
  let activeTab = 'all'
  let offset = 0
  let total = 0
  let counts = { all: 0, ai_viral: 0, hook: 0 }
  let records = []

  // 详情页状态：严格绑定当前对象（素材 / 作品 / 选中记录），绝不混入其他作品的拆解内容。
  let detailMethod = 'ai_viral'
  let detailOrigin = 'list'
  let subject = null // { workId, downloadId, title, caption, author, douyinId, stats, sourceUrl, bytes, duration, download }
  let viralRuns = []
  let hookRuns = []
  let activeViralId = null
  let activeViralDetail = null
  let activeHookId = null
  let activeHookDetail = null
  let sourceItem = null
  let shotIndex = 0
  let listRevision = 0
  let detailRevision = 0
  let elapsedTimer = null

  function clearElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer)
      elapsedTimer = null
    }
  }

  function syncElapsedTimer() {
    const shouldTick = stage === 'detail' && detailMethod === 'ai_viral' && busy(activeViralDetail?.status)
    if (!shouldTick) {
      clearElapsedTimer()
      return
    }
    if (elapsedTimer) return
    elapsedTimer = setInterval(() => {
      if (stage !== 'detail' || !busy(activeViralDetail?.status)) {
        clearElapsedTimer()
        return
      }
      const metaEl = inspector?.querySelector('.loading-panel-meta')
      if (metaEl) metaEl.textContent = formatElapsed(activeViralDetail.createdAt)
    }, 1000)
  }

  function setStage(next) {
    stage = next
    if (listStage) listStage.hidden = next !== 'list'
    if (detailStage) detailStage.hidden = next !== 'detail'
    if (next !== 'detail') {
      stopClip()
      clearElapsedTimer()
    }
  }

  function syncListTabs() {
    for (const tab of methodTabs?.querySelectorAll('[data-breakdown-tab]') || []) {
      tab.setAttribute('aria-selected', String(tab.dataset.breakdownTab === activeTab))
    }
    for (const badge of methodTabs?.querySelectorAll('[data-breakdown-count]') || []) {
      const key = badge.dataset.breakdownCount
      if (key in counts) badge.textContent = String(counts[key] ?? 0)
    }
    for (const card of methodBanner?.querySelectorAll('[data-guide-method]') || []) {
      const match = activeTab === 'all' || card.dataset.guideMethod === activeTab
      card.classList.toggle('is-active', match && activeTab !== 'all')
    }
  }

  function renderList() {
    syncListTabs()
    const tabName = activeTab === 'ai_viral' ? 'AI 爆款拆解' : activeTab === 'hook' ? 'Hook 拆解' : '全部拆解'
    if (listSummary) listSummary.textContent = `${tabName} · 共 ${total} 条记录 · 本页 ${records.length} 条`
    Table(listRows, records.length ? records.map(item => {
      const meta = methodMeta(item)
      const isHook = item.recordType === 'hook'
      const subBits = [
        item.author ? `作者 ${item.author}` : '',
        item.workId ? `作品 #${item.workId}` : '',
        !isHook && Number.isFinite(item.frameCount) && item.frameCount > 0 ? `${item.frameCount} 镜` : '',
        isHook && item.hookType ? `钩子：${item.hookType}` : '',
      ].filter(Boolean)
      const exportHref = isHook
        ? `${api}/studio/blueprints/${encodeURIComponent(item.id)}/export.html`
        : (item.status === 'completed' ? `${api}/breakdowns/${encodeURIComponent(item.id)}/VIDEO.md` : '')
      return `<tr class="breakdown-row-clickable" data-open-record="${esc(item.id)}" data-record-type="${esc(item.recordType || 'ai_viral')}">
        <td><div class="breakdown-row-title"><strong>${esc(item.title || '抖音视频')}</strong>${subBits.length ? `<small>${esc(subBits.join(' · '))}</small>` : ''}</div></td>
        <td><span class="bd-method-badge ${meta.cls}">${esc(meta.badge)}</span><small class="bd-method-sub">${esc(meta.sub)}</small></td>
        <td>${statusPill(item)}</td>
        <td class="cell-time">${esc(formatTimestamp(item.createdAt))}</td>
        <td><div class="cell-actions"><button type="button" data-open-record="${esc(item.id)}" data-record-type="${esc(item.recordType || 'ai_viral')}">进入详情</button>${!isHook && item.status === 'completed' ? `<button type="button" data-adapt-breakdown="${esc(item.id)}">复刻节奏</button>` : ''}${exportHref ? `<a class="button" href="${esc(exportHref)}" download>导出</a>` : ''}</div></td>
      </tr>`
    }).join('') : EmptyState(
      activeTab === 'hook'
        ? '还没有 Hook 拆解记录。点击右上角「新建 Hook 拆解」，或在作品列表中点击「Hook 拆解」。'
        : activeTab === 'ai_viral'
          ? '还没有 AI 爆款拆解记录。点击右上角「新建 AI 爆款拆解」，或从素材库视频进入拆解。'
          : '还没有拆解记录。选择「新建 AI 爆款拆解」或「新建 Hook 拆解」开始分析。',
      { columns: 5 },
    ))
    if (listPager) {
      listPager.innerHTML = total > perPage ? renderPager({ offset, total, pageSize: perPage, scope: 'breakdowns' }) : ''
      bindPager(listPager, {
        onPage: nextPage => {
          const pages = Math.max(1, Math.ceil(total / perPage))
          offset = (Math.min(pages, Math.max(1, Math.trunc(nextPage))) - 1) * perPage
          loadList().catch(reportError)
        },
      })
    }
  }

  async function loadList({ silent = false } = {}) {
    const token = ++listRevision
    if (!silent && listRows) {
      listRows.classList?.add('is-loading-list')
      if (!records.length) listRows.innerHTML = `<tr><td colspan="5">${LoadingState('正在读取拆解列表…')}</td></tr>`
    }
    try {
      const params = new URLSearchParams({ type: activeTab, limit: String(perPage), offset: String(offset) })
      const res = await request(`/breakdowns?${params}`)
      if (token !== listRevision) return
      total = res.total ?? (res.items || []).length
      counts = res.counts || counts
      const last = Math.max(0, Math.ceil(total / perPage) - 1) * perPage
      if (offset > last && total > 0) {
        offset = last
        return loadList({ silent })
      }
      records = res.items || []
      renderList()
    } finally {
      if (token === listRevision) listRows?.classList?.remove('is-loading-list')
    }
  }

  function setDetailMethod(nextMethod) {
    detailMethod = nextMethod === 'hook' ? 'hook' : 'ai_viral'
    if (detailMethod !== 'ai_viral') stopClip()
    for (const tab of detailTabs?.querySelectorAll('[data-detail-method]') || []) {
      tab.setAttribute('aria-selected', String(tab.dataset.detailMethod === detailMethod))
    }
    if (viralPane) viralPane.hidden = detailMethod !== 'ai_viral'
    if (hookPane) hookPane.hidden = detailMethod !== 'hook'
    const badge = $('breakdown-detail-badge')
    if (badge) {
      if (detailMethod === 'hook') {
        badge.className = 'bd-method-badge is-hook'
        badge.textContent = '当前模式：Hook 拆解（黄金 3 秒开场逆向）'
      } else {
        const vision = activeViralDetail?.useVision ?? form?.elements?.useVision?.checked
        badge.className = `bd-method-badge ${vision ? 'is-vision' : 'is-viral'}`
        badge.textContent = vision ? '当前模式：AI 爆款拆解（AI 视觉看图 + 抽帧）' : '当前模式：AI 爆款拆解（本地抽帧 + 8 维）'
      }
    }
    syncElapsedTimer()
  }

  function updateBackBar() {
    const label = $('breakdown-back-label')
    const gotoList = $('breakdown-goto-list')
    if (label) label.textContent = BACK_LABEL[detailOrigin] || '返回拆解列表'
    if (gotoList) gotoList.hidden = detailOrigin === 'list'
  }

  function renderSubjectCard() {
    if (!subjectCard) return
    if (!subject) {
      subjectCard.hidden = true
      subjectCard.replaceChildren()
      return
    }
    const meta = [
      subject.workId ? `作品 ID：${subject.workId}` : '',
      subject.author ? `作者：${subject.author}${subject.douyinId ? ` (@${subject.douyinId})` : ''}` : '',
      subject.stats ? `赞 ${num(subject.stats.digg_count)} · 评 ${num(subject.stats.comment_count)} · 藏 ${num(subject.stats.collect_count)}` : '',
      subject.downloadId ? '已绑定本地视频素材' : '',
    ].filter(Boolean)
    subjectCard.hidden = false
    subjectCard.innerHTML = `<div class="breakdown-subject-head">
        <h2>${esc(subject.title || (subject.workId ? `作品 ${subject.workId}` : '当前拆解对象'))}</h2>
        <div class="cell-actions">
          ${subject.workId ? `<button type="button" data-detail-analysis="${esc(subject.workId)}">作品分析</button>` : ''}
          ${subject.workId ? `<button type="button" data-detail-clone="${esc(subject.workId)}" data-clone-title="${esc(subject.title || '抖音视频')}">医美克隆方案</button>` : ''}
        </div>
      </div>
      ${meta.length ? `<div class="breakdown-subject-meta">${meta.map(m => `<span>${esc(m)}</span>`).join('')}</div>` : ''}
      ${subject.caption && subject.caption !== subject.title ? `<p class="breakdown-subject-caption">${esc(subject.caption)}</p>` : ''}`
  }

  function selectSource(item) {
    sourceItem = item || null
    if (!form) return
    form.elements.url.disabled = Boolean(item)
    $('breakdown-link-entry').hidden = Boolean(item)
    $('breakdown-material-entry').hidden = !item
    $('breakdown-source-label').hidden = Boolean(item)
    $('breakdown-material-label').hidden = !item
    $('breakdown-material-name').textContent = item ? `素材库 · ${item.title || item.file_name || '已下载视频'}` : ''
  }

  function renderVersionsBar() {
    if (viralVersionsBox) {
      if (viralRuns.length > 1) {
        viralVersionsBox.hidden = false
        viralVersionsBox.innerHTML = `<span>当前对象 AI 爆款拆解记录（${viralRuns.length}）：</span>` + viralRuns.map((run, idx) => {
          const modeText = run.useVision ? 'AI 视觉' : '本地抽帧'
          const active = run.id === activeViralId
          return `<button type="button" class="breakdown-version-pill" data-select-viral="${esc(run.id)}" aria-current="${active ? 'true' : 'false'}">#${idx + 1} ${esc(modeText)} · ${esc(phases[run.status] || run.status)}</button>`
        }).join('')
      } else {
        viralVersionsBox.hidden = true
        viralVersionsBox.replaceChildren()
      }
    }
    if (hookVersionsBox) {
      if (hookRuns.length > 1) {
        hookVersionsBox.hidden = false
        hookVersionsBox.innerHTML = `<span>当前对象 Hook 拆解记录（${hookRuns.length}）：</span>` + hookRuns.map((run, idx) => {
          const active = run.id === activeHookId
          return `<button type="button" class="breakdown-version-pill" data-select-hook="${esc(run.id)}" aria-current="${active ? 'true' : 'false'}">#${idx + 1} ${esc(run.hookType || 'Hook 拆解')} · ${esc(formatTimestamp(run.createdAt))}</button>`
        }).join('')
      } else {
        hookVersionsBox.hidden = true
        hookVersionsBox.replaceChildren()
      }
    }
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
    const shot = activeViralDetail?.report?.shots?.[shotIndex]
    const id = activeViralDetail?.downloadId || activeViralDetail?.report?.downloadId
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
    const shots = activeViralDetail?.report?.shots || []
    const shot = shots[index]
    if (!shot) return
    stopClip()
    if ($('shot-play-feedback')) $('shot-play-feedback').textContent = ''
    shotIndex = index
    const base = `${api}/breakdowns/${encodeURIComponent(activeViralDetail.id)}`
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

  function renderViralDetail() {
    if (!inspector) return
    const row = activeViralDetail
    if (!row) {
      const emptyMsg = subject
        ? '当前作品 / 素材尚未运行过 AI 爆款拆解。确认上方来源与视觉模型选项后，点击「开始 AI 爆款拆解」。'
        : '粘贴作品链接或从素材库选择视频，点击「开始 AI 爆款拆解」。'
      inspector.innerHTML = `<p class="creative-placeholder">${emptyMsg}</p>`
      syncElapsedTimer()
      return
    }
    const meta = methodMeta(row)
    const status = `<span class="badge ${row.status === 'failed' ? 'bad' : row.status === 'completed' ? 'ok' : 'info'}${busy(row.status) ? ' status-pulse' : ''}">${esc(phases[row.status] || row.status)}</span>`
    const heading = `<header class="breakdown-heading"><h3>${esc(row.title || '抖音视频')}</h3><span class="bd-method-badge ${meta.cls}">${esc(meta.badge)}</span>${status}<small>${esc(formatTimestamp(row.createdAt))}</small></header>`
    if (busy(row.status)) {
      const stageCfg = STAGE_BY_STATUS[row.status] || STAGE_BY_STATUS.queued
      inspector.innerHTML = `${heading}${LoadingState(stageCfg.title, stageCfg.detail, {
        steps: VIRAL_STEPS,
        activeStep: stageCfg.step,
        progressStage: stageCfg.progressStage,
        meta: formatElapsed(row.createdAt),
      })}`
      syncElapsedTimer()
      return
    }
    clearElapsedTimer()
    if (row.status === 'failed') {
      inspector.innerHTML = `${heading}<div class="breakdown-failure"><h3>AI 爆款拆解未完成</h3><p>${esc(row.error || '请检查源视频和 DSH 全局模型设置后重试。')}</p>${row.sourceUrl || row.downloadId ? '<button type="button" data-reuse-source>使用当前素材重新拆解</button>' : ''}</div>`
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
    inspector.innerHTML = `<div class="breakdown-report-head">
      ${heading}
      <div class="breakdown-summary">${details.map(item => `<span>${esc(item)}</span>`).join('')}</div>
      <a class="button breakdown-export" download href="${esc(base)}/VIDEO.md"><svg class="icon" aria-hidden="true"><use href="#i-download"/></svg>导出 VIDEO.md</a>
      <div class="cell-actions">
        ${shots.length && row.status === 'completed' ? `<button type="button" class="button primary" data-adapt-breakdown="${esc(row.id)}">用此节奏创作品牌视频</button>` : ''}
        ${row.workId ? `<button type="button" data-analysis-breakdown="${esc(row.id)}" data-analysis-work-id="${esc(row.workId)}">作品分析</button>` : ''}
        ${row.workId ? `<button type="button" data-benchmark-add="${esc(row.workId)}">加入多标杆对照</button>` : ''}
        ${row.workId ? `<button type="button" data-detail-clone="${esc(row.workId)}" data-clone-title="${esc(row.title || '抖音视频')}">医美克隆方案</button>` : ''}
      </div>
    </div>
      ${shots.length ? renderCutRhythmBar(shots, report.duration, report) : ''}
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

  function renderHookDetail() {
    if (!hookInspector) return
    const bp = activeHookDetail
    if (!bp) {
      const msg = subject
        ? '当前作品尚未执行过 Hook 拆解。确认上方作品 ID 与文案后，点击「执行 Hook 拆解」。'
        : '填写对标作品 ID 或开场文案后，点击「执行 Hook 拆解」。'
      hookInspector.innerHTML = `<p class="creative-placeholder">${msg}</p>`
      return
    }
    hookInspector.innerHTML = `<article class="breakdown-hook-card">${renderBlueprintDetail(bp, { interactive: true })}</article>`
  }

  async function fetchViralDetail(id, token) {
    if (!id) {
      activeViralDetail = null
      renderViralDetail()
      return
    }
    if (!activeViralDetail || activeViralDetail.id !== id) {
      inspector.innerHTML = LoadingState('正在读取 AI 爆款拆解详情…')
    }
    const { breakdown } = await request(`/breakdowns/${encodeURIComponent(id)}`)
    if (token !== detailRevision) return
    activeViralId = breakdown.id
    activeViralDetail = breakdown
    shotIndex = 0
    renderViralDetail()
    setDetailMethod(detailMethod)
  }

  async function fetchHookDetail(id, token) {
    if (!id) {
      activeHookDetail = null
      renderHookDetail()
      return
    }
    if (!activeHookDetail || activeHookDetail.blueprint_id !== id) {
      hookInspector.innerHTML = LoadingState('正在读取 Hook 拆解详情…')
    }
    const { blueprint } = await request(`/studio/blueprints/${encodeURIComponent(id)}`)
    if (token !== detailRevision) return
    activeHookId = blueprint.blueprint_id
    activeHookDetail = blueprint
    renderHookDetail()
  }

  function resetDetailContext() {
    stopClip()
    clearElapsedTimer()
    subject = null
    viralRuns = []
    hookRuns = []
    activeViralId = null
    activeViralDetail = null
    activeHookId = null
    activeHookDetail = null
    selectSource(null)
    if (form) {
      form.elements.url.value = ''
      // 切换素材时重新选择，避免沿用上一次向模型发送关键帧的设置。
      form.elements.useVision.checked = false
    }
    if (hookForm) {
      hookForm.elements.workId.value = ''
      hookForm.elements.customCaption.value = ''
    }
    renderSubjectCard()
    renderVersionsBar()
  }

  async function loadScopedHistory({ workId = null, downloadId = null, preferredViralId = null, preferredHookId = null } = {}, token) {
    if (!workId && !downloadId) return
    const params = new URLSearchParams({ type: 'all', limit: '30', offset: '0' })
    if (workId) params.set('workId', String(workId))
    if (downloadId) params.set('downloadId', String(downloadId))
    const res = await request(`/breakdowns?${params}`)
    if (token !== detailRevision) return
    const items = res.items || []
    viralRuns = items.filter(item => item.recordType !== 'hook')
    hookRuns = items.filter(item => item.recordType === 'hook')
    renderVersionsBar()

    const nextViralId = preferredViralId || viralRuns[0]?.id || null
    const nextHookId = preferredHookId || hookRuns[0]?.id || null
    await Promise.all([
      nextViralId ? fetchViralDetail(nextViralId, token) : Promise.resolve().then(() => { activeViralDetail = null; renderViralDetail() }),
      nextHookId ? fetchHookDetail(nextHookId, token) : Promise.resolve().then(() => { activeHookDetail = null; renderHookDetail() }),
    ])
  }

  async function openForMaterial(item, method = 'ai_viral', { origin = 'materials' } = {}) {
    if (!item) return
    const token = ++detailRevision
    detailOrigin = origin
    resetDetailContext()
    setStage('detail')
    setDetailMethod(method)
    updateBackBar()
    showView('breakdowns', { load: false })

    subject = {
      workId: item.work_id ? String(item.work_id) : '',
      downloadId: item.download_id,
      title: item.title || item.file_name || (item.work_id ? `作品 ${item.work_id}` : '本地素材'),
      author: item.author || '',
      caption: item.title || '',
    }
    selectSource(item)
    if (hookForm) {
      hookForm.elements.workId.value = subject.workId
      hookForm.elements.customCaption.value = item.title || ''
    }
    renderSubjectCard()
    inspector.innerHTML = LoadingState('正在加载该素材的 AI 爆款拆解状态…')
    if (subject.workId) hookInspector.innerHTML = LoadingState('正在加载该作品的 Hook 拆解状态…')
    else renderHookDetail()

    try {
      await loadScopedHistory({ workId: subject.workId || null, downloadId: item.download_id }, token)
    } catch (error) {
      if (token !== detailRevision) return
      inspector.innerHTML = '<p class="creative-placeholder">暂时无法读取该素材的拆解历史，你可以直接点击「开始 AI 爆款拆解」。</p>'
      reportError?.(error)
    }
  }

  async function openForExploreVideo(item, method = 'ai_viral') {
    if (!item) return
    const workId = typeof item.workId === 'string' && /^\d{5,30}$/.test(item.workId.trim()) ? item.workId.trim() : ''
    const videoUrl = (typeof item.url === 'string' && item.url.trim()) || (workId ? `https://www.douyin.com/video/${workId}` : '')
    if (!workId && !videoUrl) return
    const token = ++detailRevision
    detailOrigin = 'works'
    resetDetailContext()
    setStage('detail')
    setDetailMethod(method)
    updateBackBar()
    showView('breakdowns', { load: false })

    subject = {
      workId,
      downloadId: null,
      title: item.title || (workId ? `作品 ${workId}` : '抖音作品'),
      caption: item.title || '',
      author: item.author || '',
      stats: item.stats || null,
      sourceUrl: videoUrl,
    }
    selectSource(null)
    if (form) form.elements.url.value = videoUrl
    if (hookForm) {
      hookForm.elements.workId.value = workId
      hookForm.elements.customCaption.value = item.title || ''
    }
    renderSubjectCard()
    inspector.innerHTML = LoadingState('正在加载该作品的 AI 爆款拆解状态…')
    if (workId) hookInspector.innerHTML = LoadingState('正在加载该作品的 Hook 拆解状态…')
    else renderHookDetail()

    try {
      let localMaterial = null
      if (workId) {
        const page = await request(`/materials?q=${encodeURIComponent(workId)}&kind=video&status=completed&limit=10&offset=0`).catch(() => null)
        if (token !== detailRevision) return
        localMaterial = (page?.items || []).find(row => String(row.work_id || '') === workId && row.available && row.kind === 'video') || null
        if (localMaterial) {
          subject = { ...subject, downloadId: localMaterial.download_id }
          selectSource(localMaterial)
          renderSubjectCard()
        }
      }
      if (workId || localMaterial?.download_id) {
        await loadScopedHistory({ workId: workId || null, downloadId: localMaterial?.download_id || null }, token)
      } else {
        activeViralDetail = null
        renderViralDetail()
      }
    } catch (error) {
      if (token !== detailRevision) return
      inspector.innerHTML = '<p class="creative-placeholder">暂时无法读取该作品的拆解历史，你可以直接点击「开始 AI 爆款拆解」。</p>'
      reportError?.(error)
    }
  }

  async function openForWork(workId, method = 'ai_viral', { origin = 'worklist' } = {}) {
    if (!workId) return
    const token = ++detailRevision
    detailOrigin = origin
    resetDetailContext()
    setStage('detail')
    setDetailMethod(method)
    updateBackBar()
    showView('breakdowns', { load: false })

    subject = { workId: String(workId), title: `作品 ${workId}` }
    renderSubjectCard()
    inspector.innerHTML = LoadingState('正在读取作品信息与 AI 爆款拆解记录…')
    hookInspector.innerHTML = LoadingState('正在读取作品信息与 Hook 拆解记录…')

    try {
      const work = await request(`/works/${encodeURIComponent(workId)}`)
      if (token !== detailRevision) return
      const dl = work.download && work.download.status === 'completed' && work.download.file_path && work.download.available !== false
        ? work.download
        : null
      subject = {
        workId: String(work.aweme_id),
        downloadId: dl?.download_id || null,
        title: work.caption || `作品 ${work.aweme_id}`,
        caption: work.caption || '',
        author: work.author_nickname || '',
        douyinId: work.douyin_id || '',
        stats: { digg_count: work.digg_count, comment_count: work.comment_count, collect_count: work.collect_count },
      }
      renderSubjectCard()
      if (dl) selectSource({ download_id: dl.download_id, title: work.caption || dl.file_name || `作品 ${work.aweme_id}`, file_name: dl.file_name })
      else {
        selectSource(null)
        if (form) form.elements.url.value = work.url || `https://www.douyin.com/video/${work.aweme_id}`
      }
      if (hookForm) {
        hookForm.elements.workId.value = String(work.aweme_id)
        hookForm.elements.customCaption.value = work.caption || ''
      }
      await loadScopedHistory({ workId: String(work.aweme_id), downloadId: dl?.download_id || null }, token)
    } catch (error) {
      if (token !== detailRevision) return
      inspector.innerHTML = `<p class="creative-placeholder">${esc(error.message || '作品信息读取失败，请返回重试。')}</p>`
      hookInspector.innerHTML = `<p class="creative-placeholder">${esc(error.message || '作品信息读取失败，请返回重试。')}</p>`
      reportError?.(error)
    }
  }

  async function openRecord(id, recordType = 'ai_viral', { origin = 'list' } = {}) {
    const token = ++detailRevision
    detailOrigin = origin
    resetDetailContext()
    setStage('detail')
    setDetailMethod(recordType === 'hook' ? 'hook' : 'ai_viral')
    updateBackBar()

    try {
      if (recordType === 'hook') {
        hookInspector.innerHTML = LoadingState('正在读取 Hook 拆解详情…')
        const { blueprint } = await request(`/studio/blueprints/${encodeURIComponent(id)}`)
        if (token !== detailRevision) return
        activeHookId = blueprint.blueprint_id
        activeHookDetail = blueprint
        const workId = blueprint.work_id ? String(blueprint.work_id) : ''
        subject = {
          workId,
          title: blueprint.title || (workId ? `作品 ${workId}` : 'Hook 拆解'),
          author: blueprint.payload?.workSummary?.author || '',
          caption: blueprint.payload?.workSummary?.caption || '',
          stats: blueprint.payload?.workSummary?.stats || null,
        }
        renderSubjectCard()
        if (hookForm) {
          hookForm.elements.workId.value = workId
          hookForm.elements.customCaption.value = blueprint.payload?.workSummary?.caption || ''
        }
        if (form && workId) form.elements.url.value = `https://www.douyin.com/video/${workId}`
        renderHookDetail()
        if (workId) await loadScopedHistory({ workId, preferredHookId: blueprint.blueprint_id }, token)
        else renderViralDetail()
      } else {
        inspector.innerHTML = LoadingState('正在读取 AI 爆款拆解详情…')
        const { breakdown } = await request(`/breakdowns/${encodeURIComponent(id)}`)
        if (token !== detailRevision) return
        activeViralId = breakdown.id
        activeViralDetail = breakdown
        shotIndex = 0
        subject = {
          workId: breakdown.workId ? String(breakdown.workId) : '',
          downloadId: breakdown.downloadId || null,
          title: breakdown.title || 'AI 爆款拆解',
        }
        renderSubjectCard()
        if (breakdown.downloadId) selectSource({ download_id: breakdown.downloadId, title: breakdown.title })
        else if (form) form.elements.url.value = breakdown.sourceUrl || ''
        if (hookForm && subject.workId) hookForm.elements.workId.value = subject.workId
        renderViralDetail()
        setDetailMethod('ai_viral')
        if (subject.workId || subject.downloadId) {
          await loadScopedHistory({ workId: subject.workId || null, downloadId: subject.downloadId || null, preferredViralId: breakdown.id }, token)
        } else {
          renderHookDetail()
        }
      }
    } catch (error) {
      if (token !== detailRevision) return
      const targetBox = recordType === 'hook' ? hookInspector : inspector
      if (targetBox) targetBox.innerHTML = `<p class="creative-placeholder">${esc(error.message || '拆解记录读取失败，请返回列表重试。')}</p>`
      reportError?.(error)
    }
  }

  function openNew(method = 'ai_viral') {
    detailRevision++
    detailOrigin = 'list'
    resetDetailContext()
    setStage('detail')
    setDetailMethod(method)
    updateBackBar()
    renderViralDetail()
    renderHookDetail()
  }

  async function openList({ refresh = true } = {}) {
    detailRevision++
    setStage('list')
    if (refresh) await loadList()
    else renderList()
  }

  async function poll() {
    if (stage === 'list') {
      if (records.some(item => busy(item.status))) await loadList({ silent: true })
      return
    }
    if (stage === 'detail' && activeViralId && busy(activeViralDetail?.status)) {
      const token = detailRevision
      const { breakdown } = await request(`/breakdowns/${encodeURIComponent(activeViralId)}`)
      if (token !== detailRevision) return
      const changed = breakdown.status !== activeViralDetail?.status
      activeViralDetail = breakdown
      if (changed) {
        renderViralDetail()
        setDetailMethod(detailMethod)
        if (subject?.workId || subject?.downloadId) {
          const params = new URLSearchParams({ type: 'ai_viral', limit: '30', offset: '0' })
          if (subject.workId) params.set('workId', subject.workId)
          if (subject.downloadId) params.set('downloadId', subject.downloadId)
          const res = await request(`/breakdowns?${params}`)
          if (token === detailRevision) {
            viralRuns = res.items || []
            renderVersionsBar()
          }
        }
      }
    }
  }

  // 事件绑定：列表页分页、类型 Tab、新建按钮、进入详情
  methodTabs?.addEventListener('click', event => {
    const tab = event.target.closest('[data-breakdown-tab]')
    if (!tab) return
    const next = tab.dataset.breakdownTab
    if (next === activeTab) return
    activeTab = next
    offset = 0
    void loadList().catch(reportError)
  })
  $('breakdown-list-refresh')?.addEventListener('click', event => withBusy(event.currentTarget, () => loadList()))
  $('breakdown-new-viral')?.addEventListener('click', () => openNew('ai_viral'))
  $('breakdown-new-hook')?.addEventListener('click', () => openNew('hook'))

  listRows?.addEventListener('click', event => {
    if (event.target.closest('a[download]')) return
    const adapt = event.target.closest('[data-adapt-breakdown]')
    if (adapt) return onCreate({ breakdownId: adapt.dataset.adaptBreakdown })
    const trigger = event.target.closest('[data-open-record]')
    if (!trigger) return
    void openRecord(trigger.dataset.openRecord, trigger.dataset.recordType || 'ai_viral', { origin: 'list' })
  })

  // 详情页导航与形式切换
  $('breakdown-back')?.addEventListener('click', () => {
    if (detailOrigin === 'overview') { showView('overview'); return }
    if (detailOrigin === 'materials') { showView('materials'); return }
    if (detailOrigin === 'worklist') { showView('worklist'); return }
    if (detailOrigin === 'works') { showView('works'); return }
    void openList({ refresh: true }).catch(reportError)
  })
  $('breakdown-goto-list')?.addEventListener('click', () => {
    void openList({ refresh: true }).catch(reportError)
  })
  detailTabs?.addEventListener('click', event => {
    const tab = event.target.closest('[data-detail-method]')
    if (!tab) return
    setDetailMethod(tab.dataset.detailMethod)
  })
  subjectCard?.addEventListener('click', event => {
    const analysisBtn = event.target.closest('[data-detail-analysis]')
    if (analysisBtn) return onAnalyzeWork?.(analysisBtn.dataset.detailAnalysis, activeViralId || '')
    const cloneBtn = event.target.closest('[data-detail-clone]')
    if (cloneBtn) return onClonePlan?.({ workId: cloneBtn.dataset.detailClone, workTitle: cloneBtn.dataset.cloneTitle })
  })
  viralVersionsBox?.addEventListener('click', event => {
    const btn = event.target.closest('[data-select-viral]')
    if (!btn) return
    const token = detailRevision
    void fetchViralDetail(btn.dataset.selectViral, token).then(() => renderVersionsBar()).catch(reportError)
  })
  hookVersionsBox?.addEventListener('click', event => {
    const btn = event.target.closest('[data-select-hook]')
    if (!btn) return
    const token = detailRevision
    void fetchHookDetail(btn.dataset.selectHook, token).then(() => renderVersionsBar()).catch(reportError)
  })

  // 提交 AI 爆款拆解
  form?.addEventListener('submit', event => {
    event.preventDefault()
    const token = detailRevision
    withBusy(event.submitter, async () => {
      const source = sourceItem ? { downloadId: sourceItem.download_id } : { url: form.elements.url.value.trim() }
      const useVision = Boolean(form.elements.useVision.checked)
      inspector.innerHTML = LoadingState(
        useVision ? '正在提交 AI 爆款拆解（含视觉模型看图）…' : '正在提交 AI 爆款拆解…',
        '正在校验视频素材与队列状态，提交后将实时展示进度。',
      )
      try {
        const { breakdown } = await request('/breakdowns', { method: 'POST', body: { ...source, useVision } })
        if (token !== detailRevision) return
        stopClip()
        activeViralId = breakdown.id
        activeViralDetail = breakdown
        shotIndex = 0
        if (!subject && breakdown.title) {
          subject = { workId: breakdown.workId || '', downloadId: breakdown.downloadId || null, title: breakdown.title }
          renderSubjectCard()
        }
        viralRuns = [breakdown, ...viralRuns.filter(r => r.id !== breakdown.id)]
        renderVersionsBar()
        renderViralDetail()
        setDetailMethod('ai_viral')
        if (form.elements.url.value.trim() === source.url) form.elements.url.value = ''
        announce?.(useVision ? '已提交 AI 爆款拆解（视觉模式），正在处理…' : '已提交 AI 爆款拆解，正在处理…')
      } catch (error) {
        if (token === detailRevision) renderViralDetail()
        throw error
      }
    })
  })
  $('breakdown-use-link')?.addEventListener('click', () => { selectSource(null); form.elements.url.focus() })

  // 提交 Hook 拆解
  hookForm?.addEventListener('submit', event => {
    event.preventDefault()
    const token = detailRevision
    withBusy(event.submitter, async () => {
      const workId = hookForm.elements.workId.value.trim()
      const customCaption = hookForm.elements.customCaption.value.trim()
      if (!workId && !customCaption) throw new Error('请填写对标作品 ID 或开场文案。')
      hookInspector.innerHTML = LoadingState('正在执行 Hook 拆解…', '正在分析黄金 3 秒开场心理学模型、评论痛点桶与 5 条医美改写钩子。')
      try {
        const { blueprint } = await request('/studio/hook-lab', {
          method: 'POST',
          body: { ...(workId && { workId }), ...(customCaption && { customCaption }) },
        })
        if (token !== detailRevision) return
        activeHookId = blueprint.blueprint_id
        activeHookDetail = blueprint
        if (!subject) {
          subject = {
            workId: blueprint.work_id || '',
            title: blueprint.title || 'Hook 拆解',
            author: blueprint.payload?.workSummary?.author || '',
            caption: blueprint.payload?.workSummary?.caption || '',
            stats: blueprint.payload?.workSummary?.stats || null,
          }
          renderSubjectCard()
        }
        const summary = {
          id: blueprint.blueprint_id,
          recordType: 'hook',
          hookType: blueprint.payload?.hookBreakdown?.hookType || null,
          createdAt: blueprint.created_at,
        }
        hookRuns = [summary, ...hookRuns.filter(r => r.id !== summary.id)]
        renderVersionsBar()
        renderHookDetail()
        setDetailMethod('hook')
        announce?.('Hook 拆解已完成并保存。')
      } catch (error) {
        if (token === detailRevision) renderHookDetail()
        throw error
      }
    })
  })

  inspector?.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    if (button.dataset.adaptBreakdown) return onCreate({ breakdownId: button.dataset.adaptBreakdown })
    if (button.id === 'shot-play') { playClip(); return }
    if (button.hasAttribute('data-analysis-breakdown')) {
      return onAnalyzeWork?.(button.dataset.analysisWorkId || activeViralDetail?.workId || '', button.dataset.analysisBreakdown)
    }
    if (button.hasAttribute('data-shot-jump')) return displayShot(Number(button.dataset.shotJump), true)
    if (button.hasAttribute('data-benchmark-add')) return onBenchmarkAdd?.(button.dataset.benchmarkAdd)
    if (button.hasAttribute('data-detail-clone')) return onClonePlan?.({ workId: button.dataset.detailClone, workTitle: button.dataset.cloneTitle })
    if (button.id === 'shot-previous') displayShot(shotIndex - 1, true)
    if (button.id === 'shot-next') displayShot(shotIndex + 1, true)
    if (button.hasAttribute('data-shot-index')) displayShot(Number(button.dataset.shotIndex), true)
    if (button.hasAttribute('data-reuse-source') && activeViralDetail) {
      form.elements.url.value = activeViralDetail.sourceUrl || ''
      selectSource(activeViralDetail.downloadId ? { download_id: activeViralDetail.downloadId, title: activeViralDetail.title } : null)
      form.querySelector('[type="submit"]')?.focus()
    }
  })
  inspector?.addEventListener('keydown', event => {
    if (!event.target.closest('[data-shot-index]')) return
    const last = activeViralDetail.report.shots.length - 1
    const next = { ArrowLeft: Math.max(0, shotIndex - 1), ArrowRight: Math.min(last, shotIndex + 1), Home: 0, End: last }[event.key]
    if (next === undefined) return
    event.preventDefault()
    displayShot(next, true)
    inspector.querySelector(`[data-shot-index="${next}"]`).focus({ preventScroll: true })
  })
  inspector?.addEventListener('error', event => {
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

  hookInspector?.addEventListener('click', event => {
    const btn = event.target.closest('button[data-use-opening]')
    if (!btn || !activeHookDetail) return
    onUseHookForPlan?.(activeHookDetail, Number(btn.dataset.useOpening))
  })

  return {
    load: () => openList({ refresh: true }),
    openList,
    poll,
    isActive: () => (stage === 'list' ? records.some(item => busy(item.status)) : busy(activeViralDetail?.status)),
    fromMaterial: (item, method = 'ai_viral') => openForMaterial(item, method),
    openForMaterial,
    openForWork,
    openForExploreVideo,
    leave() {
      stopClip()
      clearElapsedTimer()
      listRevision++
      detailRevision++
    },
  }
}
