import { Badge, Reason, EmptyState, LoadingState, Table, enhanceForms, StatCard, Modal, beginBusy, setDisabled, JobControls, jobAvailableActions, jobConfirmation, createJobOperationGate, readJobOrMissing, isJobControlCode, jobTimePoint, TaskItemLabel, formatTimestamp, CommentCard, taskItemWorkId, statusLabel } from './components.js'
import { createExchange } from './exchange.js'
import { createExploreHost } from './explore-host.js'
import { createLivingReportHost } from './living-report-host.js'
import { createDouyinSession } from './douyin-session.js'
import { createSettings } from './settings.js'
import { createMaterialLibrary } from './material-library.js'
import { createVideoBreakdown } from './video-breakdown.js'
import { createWorkAnalysis } from './work-analysis.js'
import { createClonePlan } from './clone-plan.js'
import { createMedStudio } from './med-studio.js'
import { escapeHtml as esc, mountReport, safeWorkUrl, explainCode, renderPager, bindPager } from './report-view.js'
import { reportHash, matchReport } from './router.js'

const $ = id => document.getElementById(id)
const API = '/douyin-pipeline/api'
// 工作台依赖的管道接口版本：低于它时新页面会命中 not_found，需要重启管道服务。
const MIN_API_VERSION = 6
const state = { view: 'overview', reportRevision: 0, dialogRevision: 0, reportDispose: null, requests: new Set(), stopped: false, pollBusy: false, errorOffline: false, overviewKey: null, commentWorkId: null, revisions: {}, healthSummary: null, backendSummary: null }
const names = { materials: '素材库', breakdowns: '爆款拆解', overview: '企业自媒体工作台', soyoung: '医美百科词库', matrix: '作品导入', tasks: '采集任务', settings: '管理设置', accounts: '博主列表', comments: '评论列表', works: '作品搜索', worklist: '作品列表', studio: '医美选题与拆解', reports: '报告库', report: '交互内容复盘', 'living-report': '持续报告' }
const groups = { materials: '创作', breakdowns: '创作', overview: '', works: '采集', worklist: '洞察', matrix: '采集', tasks: '采集', accounts: '洞察', comments: '洞察', reports: '洞察', report: '洞察', 'living-report': '洞察', studio: '创作', soyoung: '创作', settings: '管理' }
const types = { keyword_search: '关键词搜索', link_import: '矩阵链接导入', refresh: '互动与评论刷新' }
const ticket = key => (state.revisions[key] = (state.revisions[key] || 0) + 1)
const current = (key, value) => !state.stopped && state.revisions[key] === value
const sourceName = source => ({ internal: '内部矩阵', external: '外部发现', all: '全部作品' })[source] || '来源未知'
const num = value => value == null ? '未获取' : Number(value).toLocaleString('zh-CN')
const time = formatTimestamp
const flagList = value => Array.isArray(value) ? value : typeof value === 'string' ? value.split(',').filter(Boolean) : []
const badge = Badge
const rowEmpty = (columns, text) => EmptyState(text, { columns })
const detailModal = Modal($('detail-dialog'))
const confirmModal = Modal($('confirm-dialog'))
const jobModal = Modal($('job-confirm-dialog'))
// 桌面内置模式下主进程每次启动下发随机写令牌（经 preload 桥取同一个值，宿主从 env 校验）；
// 独立部署没有桥，回落静态工作台标记。令牌是异步取的：加载初期的极短窗口内仍是标记，
// 而写操作都发生在页面加载完成之后。插件页以同源 iframe 内嵌在桌面壳里，壳的 preload 桥
// 只挂在父窗口上（build 6 打包实测子框架没有 preload），所以这里回退到 window.parent 取。
const hostBridge = (() => { try { return window.dshDesktop ?? window.parent?.dshDesktop ?? null } catch { return null } })()
let writeHeaderValue = 'workbench'
hostBridge?.workbenchWriteToken?.().then(token => { if (typeof token === 'string' && token) writeHeaderValue = token }).catch(() => {})
const jobCache = new Map(), jobGate = createJobOperationGate()
let jobDetailId = null, jobIntent = null
const exchange = createExchange({ request, withBusy, announce, reportError, showView: navigate, askConfirmComment })
const exploreHost = createExploreHost({ request, desktop: Boolean(hostBridge), native: hostBridge, login: () => $('douyin-account').click(), notify: announce, onAnalyze: item => breakdowns.openForExploreVideo(item, 'ai_viral') })
const livingReportHost = createLivingReportHost({ request, login: () => $('douyin-account').click(), notify: announce, getTheme: () => document.body.dataset.theme || 'light' })
const douyinSession = createDouyinSession({ request, withBusy, announce, onChange: value => { exploreHost.update(value); livingReportHost.update(value) }, onAuthorized: () => { void loadHealth() } })
const settings = createSettings({ request, withBusy, announce })
const analysis = createWorkAnalysis({ request, withBusy, announce, reportError, api: API })
const clonePlan = createClonePlan({ request, withBusy, announce, reportError })
const medStudio = createMedStudio({ request, withBusy, announce, reportError, showView: navigate })
const benchmarkSelection = new Set()
function syncBenchmarkTray() {
  const tray = $('benchmark-tray')
  if (tray) {
    tray.hidden = benchmarkSelection.size === 0
    if ($('benchmark-tray-count')) $('benchmark-tray-count').textContent = `已加入标杆对照 ${benchmarkSelection.size} / 5 条`
  }
  document.querySelectorAll('button[data-benchmark-toggle]').forEach(btn => {
    const active = benchmarkSelection.has(btn.dataset.benchmarkToggle)
    btn.textContent = active ? '移出对照' : '加入对照'
    btn.setAttribute('aria-pressed', String(active))
  })
}
const addAndOpenBenchmark = workId => {
  if (workId) {
    if (benchmarkSelection.size >= 5 && !benchmarkSelection.has(workId)) announce('对照池最多 5 条作品，已为你打开多标杆对照。')
    else benchmarkSelection.add(workId)
    syncBenchmarkTray()
  }
  return withBusy($('benchmark-tray-go'), () => medStudio.openBenchmarkCompare([...benchmarkSelection]))
}
const breakdowns = createVideoBreakdown({ onCreate: openCreator, request, withBusy, announce, reportError, showView: navigate, onAnalyzeWork: analysis.openForWork, onClonePlan: clonePlan.open, onBenchmarkAdd: addAndOpenBenchmark, onUseHookForPlan: (bp, idx) => medStudio.openPlanFromHook(bp, idx), api: API })
const materials = createMaterialLibrary({ onCreate: openCreator, request, withBusy, announce, reportError, openConfirm, onAnalyze: breakdowns.openForMaterial, onAnalyzeWork: analysis.openForWork, api: API })

// 工作区只挂载一次。页面切换仅暂停它，采集状态轮询单独更新，保留未保存的编辑。
let creator = null
function openCreator(intent) {
  navigate('overview', { creatorIntent: intent })
}
async function enterCreator(intent) {
  const revision = ticket('creator')
  if (!creator) {
    const root = $('creator-root')
    try {
      const { mountCreator } = await import('./creator.js')
      if (!current('creator', revision) || state.view !== 'overview') return
      creator = mountCreator(root, {
        api: API, request, navigate, announce,
        login: () => $('douyin-account').click(),
        openMaterial: item => breakdowns.openForMaterial(item, 'ai_viral', { origin: 'overview' }),
      })
    } catch (error) {
      if (!current('creator', revision) || state.view !== 'overview') return
      root.textContent = '创作工作区加载失败，请刷新页面或更新工作台插件。其他功能可从导航打开。'
      throw error
    }
  }
  await creator.enter(intent)
}
function leaveCreator() {
  ticket('creator')
  creator?.leave()
}

let interactiveOps = 0
function beginProgress() {
  interactiveOps++
  const bar = $('global-progress')
  if (bar) bar.hidden = false
}
function endProgress() {
  interactiveOps = Math.max(0, interactiveOps - 1)
  const bar = $('global-progress')
  if (bar && interactiveOps === 0) bar.hidden = true
}

// 提示条 10 秒自动消失：announce 重置计时；手动关闭也清计时器，避免把之后的新提示提前关掉。
let noticeTimer = null
function announce(message) {
  $('notice-text').textContent = message
  $('notice').hidden = false
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { $('notice').hidden = true }, 10_000)
}
function reportError(error) {
  if (error.name === 'AbortError' || state.stopped) return
  $('error-text').textContent = error.message || '操作失败，请重试。'
  $('error-banner').hidden = false
  // 记下这次是不是「连不上管道」：管道恢复后这条提示就不再成立，由 renderHealth 撤掉
  state.errorOffline = error.code === 'pipeline_unreachable' || error.code === 'network'
}
function showVersionBanner(detail) { $('version-detail').textContent = detail; $('version-banner').hidden = false }
const outdatedText = version => `管道服务仍是 ${version || '旧版本'}，品牌项目和视频合成需要新版服务。请更新并重启管道或桌面应用，再点「已重启，重新检测」。`
// 404 按业务码给出可执行的下一步；not_found 表示管道进程早于当前代码启动。
const missingText = { work_not_found: '作品不存在或已删除。', job_not_found: '任务不存在或已删除。', report_not_found: '这份快照不存在或已被删除。', comment_not_found: '评论记录不存在或已删除。', download_not_found: '下载任务不存在或已删除。', blueprint_not_found: '拆解记录不存在或已删除。', writeback_not_found: '回传记录不存在或已删除。' }
function failureText(result, code, status) {
  if (code === 'global_collection_paused') return '平台采集仍暂停：请先在采集器完成人工登录或验证，再解除全局暂停，然后恢复此任务。'
  if (code === 'not_found') return result.message || '管道服务未提供该接口：管道进程版本过旧，请重启管道服务后重试。'
  return result.message || missingText[code] || (status === 404 ? `请求的内容不存在（${code || status}）。` : '') || code || `请求失败（${status}）`
}
async function request(path, { method = 'GET', body, signal } = {}) {
  const controller = new AbortController()
  state.requests.add(controller)
  let response
  try {
    response = await fetch(API + path, {
      method, credentials: 'same-origin', signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Douyin-Request': writeHeaderValue },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body || {}) }),
    })
  } catch (error) {
    if (error.name === 'AbortError') throw error
    throw Object.assign(new Error('无法连接管道服务，请确认管道服务已启动。'), { code: 'network' })
  }
  try {
    let result
    const rawText = await response.text()
    try { result = JSON.parse(rawText) } catch {
      if (response.status === 502 || /Harness proxy failed/i.test(rawText)) {
        throw Object.assign(new Error('本地代理请求超时或连接中断（502），请稍后重试。'), { status: response.status, code: 'proxy_failed' })
      }
      if (response.status === 503 || /Harness unavailable/i.test(rawText)) {
        throw Object.assign(new Error('本地服务正在启动或重启中（503），请稍候重试。'), { status: response.status, code: 'service_unavailable' })
      }
      throw new Error('服务返回了无法识别的响应，请检查管道版本。')
    }
    const code = result?.error || result?.code
    if (!response.ok) {
      if (response.status === 404 && code === 'not_found') showVersionBanner(outdatedText(result.pipelineVersion))
      throw Object.assign(new Error(failureText(result, code, response.status)), { status: response.status, code })
    }
    return result
  } finally { state.requests.delete(controller) }
}
async function withBusy(button, fn) {
  const release = beginBusy(button)
  if (!release) return
  beginProgress()
  try { await fn() } catch (error) { reportError(error) }
  finally { endProgress(); release() }
}

function data(form) { return Object.fromEntries([...new FormData(form)].filter(([, value]) => String(value).trim() !== '').map(([key, value]) => [key, String(value).trim()])) }
function exportLink(path) { return API + path }
function validateRange(values) {
  if (values.since && values.until && values.since > values.until) throw new Error('开始日期不能晚于截止日期。')
}

/* ---------- 路由：#<view> 与 #report/<id>；前进后退、深链与导航走同一条路 ---------- */
let suppressHash = false
// 视图路由表：地址栏片段 → 视图名（含旧书签 #keywords 的兼容）。地址栏是不可信输入，
// 这里只拿它与固定字面量做比较，查不到就不切换：传给视图函数的永远是表里的常量。
const routes = Object.freeze([['overview', 'overview'], ['soyoung', 'soyoung'], ['matrix', 'matrix'], ['tasks', 'tasks'], ['settings', 'settings'], ['accounts', 'accounts'], ['comments', 'comments'], ['works', 'works'], ['worklist', 'worklist'], ['studio', 'studio'], ['materials', 'materials'], ['breakdowns', 'breakdowns'], ['reports', 'reports'], ['living-report', 'living-report'], ['keywords', 'works']])
function parseHash() {
  const raw = location.hash.slice(1)
  if (!raw) return { view: 'overview' }
  for (const [hash, view] of routes) if (hash === raw) return { view }
  if (raw === 'report' || raw === 'report/') return { view: 'reports' }
  // 只识别「要打开报告」这个意图；报告 id 不从地址栏取，见 openReport。
  if (raw.startsWith('report/')) return { view: 'report' }
  return null
}
function showView(view, { load = true, focus = false, creatorIntent } = {}) {
  if (!names[view]) return
  setNav(false)
  if (state.view === 'overview' && view !== 'overview') leaveCreator()
  if (state.view === 'breakdowns' && view !== 'breakdowns') breakdowns.leave()
  if (state.view !== view) {
    state.overviewKey = null
    if (state.view === 'worklist') {
      if ($('detail-dialog').open) { state.dialogRevision++; detailModal.close() }
      if ($('confirm-dialog').open) confirmModal.close()
    }
  }
  if (view === 'works') exploreHost.enter()
  else exploreHost.leave()
  if (view === 'living-report') livingReportHost.enter()
  else livingReportHost.leave()
  state.view = view
  document.querySelectorAll('.view').forEach(section => { section.hidden = section.id !== `view-${view}` })
  document.querySelectorAll('a.nav-link[data-view]').forEach(link => link.dataset.view === (view === 'report' ? 'reports' : view) ? link.setAttribute('aria-current', 'page') : link.removeAttribute('aria-current'))
  $('page-breadcrumb').textContent = [groups[view], names[view]].filter(Boolean).join(' / ')
  if (view !== 'report') { state.reportDispose?.(); state.reportDispose = null; $('report-stage').replaceChildren(); state.reportRevision++ }
  const heading = view !== 'report' ? $(`view-${view}`)?.querySelector('h1') : null
  if (focus && heading) { heading.setAttribute('tabindex', '-1'); heading.focus() }
  else window.scrollTo(0, 0)
  if (load) {
    beginProgress()
    loadView(creatorIntent).catch(reportError).finally(endProgress)
  }
}
// 页内跳转由这里切换视图并把地址栏同步成可回退的记录；随后的 hashchange 不再重复加载。
function navigate(view, { load = true, creatorIntent } = {}) {
  if (!names[view]) return
  const target = `#${view}`
  if (location.hash !== target) { suppressHash = true; location.hash = target }
  showView(view, { load, focus: true, creatorIntent })
}
function route({ focus = false } = {}) {
  const target = parseHash()
  if (!target) return
  if (target.view === 'report') openReport().catch(reportError)
  else showView(target.view, { focus })
}
async function loadView(creatorIntent) {
  switch (state.view) {
    case 'accounts': case 'comments': return exchange.load(state.view)
    case 'settings': return settings.load()
    case 'soyoung': return medStudio.loadSoyoung()
    case 'studio': return medStudio.loadStudio()
    case 'materials': return materials.load()
    case 'breakdowns': return breakdowns.load()
    case 'overview': return Promise.all([enterCreator(creatorIntent), loadOverview()])
    case 'works': return douyinSession.refresh()
    case 'worklist': return loadWorkResults('worklist')
    case 'tasks': return loadTasks()
    case 'reports': return loadReports()
    case 'living-report': return Promise.all([douyinSession.refresh(), livingReportHost.refresh()])
    default: return loadHealth()
  }
}

/* ---------- 服务状态：管道版本握手 + 采集器托管状态 ---------- */
function setBadge(node, tone, text, title = '') { node.className = tone ? `badge ${tone}` : 'badge'; node.textContent = text; if (title) node.title = title; else node.removeAttribute('title') }
function renderHeaderStatus() {
  const health = state.healthSummary
  const backend = state.backendSummary
  let badge = ['neutral', '检查中']
  const details = []
  if (backend?.enabled === false) {
    badge = ['neutral', '已停用']
  } else if (!health) {
    badge = ['neutral', '检查中']
  } else if (!health.online) {
    badge = ['bad', backend?.enabled ? '已停止' : '离线']
  } else if (health.outdated) {
    badge = ['warn', '需重启']
  } else if (!health.healthy) {
    badge = health.collectorBadge
  } else {
    badge = ['ok', '在线']
  }
  if (health) {
    details.push(`管道：${health.pipelineText}`)
    details.push(`采集器：${health.collectorText}${health.hint ? `（${health.hint}）` : ''}`)
  }
  if (backend) details.push(`采集后端：${backend.text}`)
  if (health?.outdatedDetail) details.push(health.outdatedDetail)
  setBadge($('health-badge'), badge[0], badge[1], details.join('\n'))
}
function renderHealth(result) {
  const online = result?.ok === true
  // 错误横幅只靠用户点关闭才隐藏。上一条是「连不上管道」而现在已经连上（停止后重启、崩溃后自动拉起）时，
  // 它和旁边的「管道在线」互相矛盾，所以在这里撤掉。轮询每 10 秒、每次切换视图都会走到这里。
  if (online && state.errorOffline) { state.errorOffline = false; $('error-banner').hidden = true }
  const version = typeof result?.pipelineVersion === 'string' ? result.pipelineVersion : ''
  const outdated = online && (Number(result.apiVersion) || 0) < MIN_API_VERSION
  const detail = result?.collectorDetail
  const known = Boolean(detail && typeof detail.mode === 'string')
  const healthy = online && (known ? detail.healthy === true : result.collector === 'ok')
  const pipeline = !online ? ['bad', '管道不可达'] : outdated ? ['warn', '管道版本过旧 · 需重启'] : ['', '管道在线']
  // disabled 只表示管道没有托管采集器。外部采集助手仍可能在线，历史重启次数也不代表正在重启。
  let collector, collectorBadge
  if (!online) collector = ['', '采集器状态未知']
  else if (healthy) collector = ['', { managed: '采集器已托管', external: '采集器为外部实例' }[detail?.mode] || '采集器可达']
  else if (detail?.mode === 'failed') collector = ['bad', '采集器启动失败']
  else if (detail?.mode === 'not_configured') {
    collector = ['warn', '未配置采集器']
    collectorBadge = ['warn', '未连采集器']
  } else if (detail?.mode === 'starting') collector = ['warn', '采集器启动中']
  else if (detail?.mode === 'managed') collector = ['warn', '采集器连接中']
  else collector = ['warn', '采集器离线']
  const guidance = !online || healthy ? '' : detail?.mode === 'disabled'
    ? '自动托管已关闭，仍可在本机创作。如需查看实时热点或采集作品，请先启动采集助手。'
    : '仍可在本机创作。查看实时热点和采集作品需要连接采集助手。'
  const hint = [typeof detail?.hint === 'string' ? detail.hint : '', Number(detail?.restarts) > 0 ? `已自动重启 ${Number(detail.restarts)} 次` : '', guidance].filter(Boolean).join('；')
  state.healthSummary = {
    online, outdated, healthy, collectorBadge: collectorBadge || collector,
    pipelineText: pipeline[1],
    collectorText: collector[1],
    hint,
    outdatedDetail: outdated ? outdatedText(version) : '',
  }
  setBadge($('collector-badge'), collector[0], collector[1], hint)
  renderHeaderStatus()
  document.querySelector('[data-status-dot]')?.setAttribute('data-state', !online ? 'bad' : healthy ? 'ok' : 'warn')
  $('version-banner').hidden = !outdated
  if (outdated) showVersionBanner(outdatedText(version))
  $('paused-banner').hidden = !result?.collection?.paused
  const signedOut = result?.collection?.reason === 'douyin_signed_out'
  $('resume-collection').hidden = signedOut
  $('pause-reason').textContent = signedOut ? '请点击右上角「抖音登录」，在当前工作台完成授权后继续采集。' : result?.collection?.reason ? `${explainCode(result.collection.reason)}。人工处理后可解除本地暂停。` : '请在工作台右上角「抖音登录」中完成授权或平台验证；解除本地暂停不会绕过平台验证，也不会自动提交新任务。'
}
async function loadHealth() {
  loadBackendControls()
  try {
    const result = await request('/health')
    renderHealth(result)
    return result
  } catch (error) { renderHealth(null); throw error }
}
function renderJobRows(jobs, compact = false) {
  for (const job of jobs) jobCache.set(job.job_id, job)
  if (!jobs.length) return compact ? EmptyState('还没有采集任务。搜索作品或导入链接后，从这里查看进度。') : rowEmpty(5, '还没有采集任务。')
  const works = job => job.type === 'keyword_search' && job.target ? `<button data-job-works="${esc(job.target)}">查看作品</button>` : ''
  if (compact) return jobs.map(job => `<div class="job-row"><div><strong>${esc(types[job.type] || job.type)} · ${esc(job.target || '未指定目标')}</strong><p>${time(job.started_at)} · 入库 ${num(job.works_kept)} · 新评论 ${num(job.comments_collected)}</p></div><div>${badge(job.status)}${works(job)}</div></div>`).join('')
  // 行内放类型、目标、任务号与起止时间。任务号不折行（窄列里省略，完整值在悬停提示和详情里）；
  // 时间点整体不拆开，避免日期被拦腰折断。
  // 不完整标记与错误码常落到同一条兜底提示：先收集再去重，同一行不重复渲染同一句话。
  const notes = job => {
    const list = [...flagList(job.incomplete_flags).map(Reason)]
    if (job.error_code && !isJobControlCode(job.error_code)) list.push(Reason(job.error_code))
    return [...new Set(list)].map(text => `<small>${text}</small>`).join('')
  }
  return jobs.map(job => { const point = jobTimePoint(job); return `<tr><td><strong>${esc(types[job.type] || job.type)}</strong><small>${esc(job.target || '')}</small><small class="mono job-id" title="${esc(job.job_id)}">${esc(job.job_id)}</small></td><td>${badge(job.status)}${notes(job)}</td><td class="num">${num(job.works_found)} / ${num(job.works_kept)} / ${num(job.comments_collected)}</td><td class="cell-time">${time(job.started_at)}<small>${point.label} <span class="nowrap">${point.value}</span></small></td><td><div class="cell-actions"><button data-job="${esc(job.job_id)}">详情</button>${works(job)}${JobControls(job, jobGate.has(job.job_id))}</div></td></tr>` }).join('')
}
$('overview-collection').addEventListener('toggle', event => {
  if (event.currentTarget.open && state.view === 'overview') loadOverview().catch(reportError)
})
async function loadOverview(health = null) {
  if (!$('overview-collection').open) return health || loadHealth()
  const revision = ticket('overview')
  const [summary, all, internal, external, recent] = await Promise.all([health || loadHealth(), request('/works?source=all&limit=1'), request('/works?source=internal&limit=1'), request('/works?source=external&limit=1'), request('/jobs?limit=5')])
  if (state.view !== 'overview' || !current('overview', revision)) return
  const cards = [[all.total, '唯一作品', '同一作品只计一次'], [internal.total, '内部矩阵', '通过链接导入'], [external.total, '外部发现', '通过关键词搜索'], [summary.keywords, '启用关键词', '采集任务的发现入口']]
  const metricKey = JSON.stringify(cards)
  // 数值没变就不重绘，避免每 10 秒轮询时整块闪动。
  if (state.overviewKey !== metricKey) { state.overviewKey = metricKey; $('overview-stats').innerHTML = cards.map(([value, label, description]) => StatCard({ value, label, description })).join('') }
  $('overview-jobs').innerHTML = renderJobRows(recent.jobs || [], true)
}

/* ---------- 作品搜索：已保存的关键词直接作为搜索条件 ---------- */
// 「更多筛选」里参与“已设条件”计数的字段（来源与排序不计）
async function loadTasks() {
  const revision = ticket('tasks')
  const { jobs } = await request('/jobs?limit=100')
  if (!current('tasks', revision)) return
  Table($('task-rows'), renderJobRows(jobs || []))
}
async function submitted(result) {
  const ids = result.jobs?.map(job => job.jobId) || (result.jobId ? [result.jobId] : [])
  announce(result.skipped || `已提交 ${ids.length} 个任务，后台排队执行。${ids.join(' · ')}`)
  navigate('tasks')
  await loadHealth()
}
const workPageSize = 30
function workPage(scope) {
  const form = $(`${scope}-filter`)
  return { scope, form, filters: data(form), offset: 0, total: 0, revision: 0 }
}
const workPages = { worklist: workPage('worklist') }

// 作品 → 素材库的归入状态：下载完成后这条视频就落在素材库里，可在行上直接跳过去。
const DOWNLOAD_STATE = {
  queued: { label: '素材排队中', tone: 'info' },
  running: { label: '素材下载中', tone: 'info' },
  completed: { label: '已归入素材库', tone: 'ok' },
  failed: { label: '素材下载失败', tone: 'bad' },
}
function downloadStateTag(work) {
  const download = work?.download
  if (!download) return ''
  const state = DOWNLOAD_STATE[download.status]
  if (!state) return ''
  const missing = download.status === 'completed' && (!download.file_path || download.available === false)
  const label = missing ? '素材文件缺失' : state.label
  return `<span class="tag tag-${missing ? 'bad' : state.tone}">${esc(label)}</span>`
}
function workRow(work, view) {
  const url = safeWorkUrl(work.url)
  const keywords = work.keywords || (work.keyword ? [work.keyword] : [])
  const filed = work?.download?.status === 'completed' && work.download.file_path && work.download.available !== false
  const materialButton = filed
    ? `<button data-material-focus="${esc(work.aweme_id)}">在素材库</button>`
    : `<button data-download-work="${esc(work.aweme_id)}">下载素材</button>`
  const isBench = typeof benchmarkSelection !== 'undefined' && benchmarkSelection.has(work.aweme_id)
  return `<tr><td class="cell-copy"><span class="mono">${esc(work.aweme_id)}</span><p>${esc(work.caption || '无文案')}</p><small>发布 ${time(work.published_at)}</small>${view === 'worklist' ? `<small>${esc((work.sources?.length ? work.sources : [work.source]).map(sourceName).join(' · '))}</small>` : ''}</td><td><strong>${esc(work.author_nickname || '未知昵称')}</strong><small>${work.douyin_id ? `@${esc(work.douyin_id)}` : '抖音号未获取'}</small></td><td><div class="tags">${downloadStateTag(work)}${keywords.map(word => `<span class="tag">${esc(word)}</span>`).join('')}</div></td><td class="num">${num(work.digg_count)} / ${num(work.comment_count)} / ${num(work.share_count)} / ${num(work.collect_count)}</td><td><div class="cell-actions"><button data-work-detail="${esc(work.aweme_id)}">详情</button><button type="button" data-creator-work="${esc(work.aweme_id)}" data-creator-title="${esc((work.caption || '').slice(0, 120))}">转为选题</button><button type="button" data-viral-work="${esc(work.aweme_id)}">AI 爆款拆解</button><button type="button" data-hook-work="${esc(work.aweme_id)}">Hook 拆解</button><button type="button" data-benchmark-toggle="${esc(work.aweme_id)}" aria-pressed="${isBench ? 'true' : 'false'}">${isBench ? '移出对照' : '加入对照'}</button><button data-clone-work="${esc(work.aweme_id)}" data-clone-title="${esc((work.caption || '').slice(0, 30) || '抖音视频')}">医美克隆方案</button>${materialButton}${url ? `<a class="button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">原作品<svg class="icon" aria-hidden="true"><use href="#i-external"/></svg></a>` : ''}<button class="danger" data-del-work="${esc(work.aweme_id)}" data-work-title="${esc((work.caption || '').slice(0, 30))}">删除</button></div></td></tr>`
}

function emptyWorkMessage(filters, view) {
  if (Object.entries(filters).some(([key, value]) => value && key !== 'sort' && !(key === 'source' && value === 'all'))) {
    return '没有匹配的作品，请调整筛选条件。'
  }
  return '本机尚未收录作品。'
}

async function loadWorkResults(view) {
  const page = workPages[view]
  const revision = ++page.revision
  const values = page.filters
  const query = new URLSearchParams({ ...values, source: values.source || 'all', limit: workPageSize, offset: page.offset })
  let result
  try { result = await request(`/works?${query}`) }
  catch (error) {
    if (revision !== page.revision || state.view !== view || state.stopped) return
    $(`${page.scope}-summary`).textContent = '作品列表读取失败'
    Table($(`${page.scope}-rows`), rowEmpty(5, '暂时无法读取本地作品，请刷新或重新查询。'))
    $(`${page.scope}-pagination`).replaceChildren()
    throw error
  }
  if (revision !== page.revision || state.view !== view || state.stopped) return
  page.total = result.total || 0
  const last = Math.max(0, Math.ceil(page.total / workPageSize) - 1) * workPageSize
  if (page.offset > last) {
    page.offset = last
    if (page.total) return loadWorkResults(view)
  }
  const works = result.works || []
  $(`${page.scope}-summary`).textContent = `匹配 ${num(page.total)} 个作品 · 当前 ${works.length} 条`
  Table($(`${page.scope}-rows`), works.length ? works.map(work => workRow(work, view)).join('') : rowEmpty(5, emptyWorkMessage(page.filters, view)))
  const pager = $(`${page.scope}-pagination`)
  pager.innerHTML = renderPager({ offset: page.offset, total: page.total, pageSize: workPageSize, scope: page.scope })
  bindPager(pager, { onPage: number => {
    const pages = Math.max(1, Math.ceil(page.total / workPageSize))
    page.offset = (Math.min(pages, Math.max(1, Math.trunc(number))) - 1) * workPageSize
    loadWorkResults(view).catch(reportError)
  } })
}

function commitWorkFilters(view) {
  const page = workPages[view], values = data(page.form)
  validateRange(values)
  page.filters = values
  page.offset = 0
}
function submitWorkFilters(view) { commitWorkFilters(view); return loadWorkResults(view) }

for (const [view, page] of Object.entries(workPages)) {
  page.form.addEventListener('submit', event => {
    event.preventDefault()
    withBusy(event.submitter, () => submitWorkFilters(view))
  })
  $(`${page.scope}-clear`).addEventListener('click', event => withBusy(event.currentTarget, () => {
    page.form.reset()
    return submitWorkFilters(view)
  }))
}
async function openWorkDetail(id) {
  const revision = ++state.dialogRevision
  openDetail('作品详情', LoadingState('正在读取作品数据…'))
  let work
  try { work = await request(`/works/${encodeURIComponent(id)}`) }
  catch (error) {
    if (revision !== state.dialogRevision || !$('detail-dialog').open) return
    $('detail-body').textContent = error.message || '作品详情读取失败，请关闭后重试。'
    return
  }
  if (revision !== state.dialogRevision || !$('detail-dialog').open) return
  const url = safeWorkUrl(work.url)
  const keywords = work.keywords || (work.keyword ? [work.keyword] : [])
  const filed = work?.download?.status === 'completed' && work.download.file_path && work.download.available !== false
  const fields = [['作品 ID', work.aweme_id], ['标准链接', work.url || '未获取'], ['发布账号', `${work.douyin_id || '?'}（${work.author_nickname || '未知昵称'}）`], ['发布时间', time(work.published_at)], ['文案', work.caption || '无文案'], ['点赞 / 评论 / 分享 / 收藏', `${num(work.digg_count)} / ${num(work.comment_count)} / ${num(work.share_count)} / ${num(work.collect_count)}`], ['播放量', work.play_count ?? '未获取'], ['来源', (work.sources || []).map(sourceName).join(' + ') || sourceName(work.source)], ['命中关键词', keywords.join('、') || '无'], ['首次采集', time(work.first_collected_at)], ['最近更新', time(work.last_collected_at)], ['采集完整性', flagList(work.incomplete_flags).map(explainCode).join('；') || '完整'], ['素材归入', work.download ? (filed ? '已归入素材库' : DOWNLOAD_STATE[work.download.status]?.label || work.download.status) : '尚未下载']]
  openDetail('作品详情', `<div class="comment-toolbar"><button data-comments="${esc(work.aweme_id)}">查看本地评论（${num(work.comment_count)}）</button><button type="button" data-creator-work="${esc(work.aweme_id)}" data-creator-title="${esc((work.caption || '').slice(0, 120))}">转为选题</button><button type="button" data-viral-work="${esc(work.aweme_id)}">AI 爆款拆解</button><button type="button" data-hook-work="${esc(work.aweme_id)}">Hook 拆解</button><button data-analysis-work="${esc(work.aweme_id)}">作品分析</button>${filed ? `<button data-material-focus="${esc(work.aweme_id)}">在素材库</button>` : ''}${url ? `<a class="button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">原作品<svg class="icon" aria-hidden="true"><use href="#i-external"/></svg></a>` : ''}</div><dl class="detail-dl">${fields.map(([key, value]) => `<dt>${key}</dt><dd>${esc(String(value))}</dd>`).join('')}</dl>`)
}
function openDetail(title, body) {
  $('detail-title').textContent = title
  $('detail-body').innerHTML = body
  detailModal.show()
}
async function loadJob(id, silent = false) {
  jobDetailId = id
  const focusedAction = silent ? document.activeElement?.dataset?.jobAction : null
  const revision = ++state.dialogRevision
  if (!silent) openDetail('任务详情', LoadingState('正在读取任务明细…'))
  const job = await readJobOrMissing(request, id)
  if (revision !== state.dialogRevision || jobDetailId !== id) return
  if (!job) {
    jobCache.delete(id); jobDetailId = null; state.dialogRevision++
    detailModal.close(); $('detail-body').replaceChildren()
    if (jobIntent?.id === id) { jobIntent = null; jobModal.setBusy(false); jobModal.close() }
    syncJobControls(); announce('该任务已删除或不存在，已关闭过期详情。')
    return
  }
  jobCache.set(id, job)
  const fields = [['任务 ID', job.job_id], ['类型', types[job.type] || job.type], ['目标', job.target], ['状态', statusLabel(job.status)], ['开始', time(job.started_at)], [jobTimePoint(job).label, jobTimePoint(job).value], [isJobControlCode(job.error_code) ? '控制说明' : '失败原因', job.error_code ? explainCode(job.error_code) : '无'], [isJobControlCode(job.error_code) ? '控制标记' : '技术错误码', job.error_code || '无'], ['不完整标记', flagList(job.incomplete_flags).map(explainCode).join('；') || '无记录'], ['说明', job.notes || '无']]
  openDetail('任务详情', `${JobControls(job, jobGate.has(id))}<button data-job="${esc(id)}">刷新状态</button>${job.type === 'keyword_search' && job.target ? `<button data-job-works="${esc(job.target)}">查看作品</button>` : ''}<p class="helper">恢复继续同一任务的未完成部分；平台验证暂停需先人工处理。暂停和终止请求可能需要等待当前采集安全停止。</p><dl class="detail-dl">${fields.map(([key, value]) => `<dt>${key}</dt><dd>${esc(value)}</dd>`).join('')}</dl>${job.items?.length ? `<h3>作品明细</h3><div class="table-wrap"><table><thead><tr><th>业务阶段 / 作品 ID</th><th>状态</th><th>不完整 / 错误</th></tr></thead><tbody>${job.items.map(item => `<tr><td><strong>${TaskItemLabel(item)}</strong><small>${esc(taskItemWorkId(item))}</small></td><td>${badge(item.status)}</td><td>${flagList(item.flags || item.incomplete_flags).map(Reason).join('；')}${(item.error || item.error_code) ? `<small>${esc(explainCode(item.error || item.error_code))}<small class="mono">${esc(item.error || item.error_code)}</small></small>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="helper">此任务尚无作品级明细。</p>'}`)
  if (focusedAction) [...$('detail-body').querySelectorAll('[data-job-action]')].find(button => button.dataset.jobAction === focusedAction)?.focus()
}
async function loadComments(id) {
  state.commentWorkId = id
  jobDetailId = null
  const revision = ++state.dialogRevision
  openDetail('作品评论', LoadingState('正在读取本地评论…'))
  const result = await request(`/works/${encodeURIComponent(id)}/comments`)
  if (revision !== state.dialogRevision) return
  const comments = result.comments || []
  const children = new Map(), roots = [], known = new Set(comments.map(c => c.cid))
  for (const comment of comments) {
    if (!comment.parent_cid || !known.has(comment.parent_cid)) roots.push(comment)
    else { if (!children.has(comment.parent_cid)) children.set(comment.parent_cid, []); children.get(comment.parent_cid).push(comment) }
  }
  const ordered = [], visited = new Set()
  const visit = comment => { if (visited.has(comment.cid)) return; visited.add(comment.cid); ordered.push(comment); (children.get(comment.cid) || []).forEach(visit) }
  roots.forEach(visit); comments.forEach(visit)
  openDetail(`作品 ${id} 的评论`, `<div class="comment-toolbar"><span>本地已采 ${comments.length} 条，不代表平台全量</span><a class="button" href="${exportLink(`/works/${encodeURIComponent(id)}/comments.csv`)}" download>导出评论 CSV<svg class="icon" aria-hidden="true"><use href="#i-download"/></svg></a><button type="button" class="danger" data-del-work-comments="${esc(id)}">清空本作品本地评论</button></div>${ordered.length ? ordered.map(comment => CommentCard(comment, known)).join('') : '<div class="empty">尚未采到评论。请检查采集任务和完整性说明。</div>'}`)
  // 每条评论的删除按钮在渲染后按顺序挂到对应卡片上。
  const cards = $('detail-body').querySelectorAll('.comment-item')
  ordered.forEach((comment, index) => {
    const card = cards[index]
    if (!card || !comment.cid) return
    const actions = document.createElement('div')
    actions.className = 'cell-actions'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'danger'
    button.dataset.delComment = comment.cid
    button.dataset.commentNick = comment.author_nickname || ''
    button.dataset.commentBody = (comment.content || '').slice(0, 40)
    button.textContent = '删除本地记录'
    actions.appendChild(button)
    card.appendChild(actions)
  })
}
async function loadReports() {
  const revision = ticket('reports')
  const result = await request('/reports')
  if (!current('reports', revision)) return
  $('report-list').innerHTML = result.reports?.length ? result.reports.map(report => `<article class="report-card"><div class="card-heading"><h2>${esc(report.title)}</h2><span class="badge neutral">固定快照</span></div><p>来源：${sourceName(report.source || report.filters?.source || 'all')}</p><p>采集区间：${esc(report.since || report.filters?.since || '全部历史')} — ${esc(report.until || report.filters?.until || '快照时')}</p><p>创建于 ${time(report.createdAt)}</p><span class="mono">${esc(report.id)}</span><div class="card-actions"><button data-report="${esc(report.id)}">打开互动复盘<svg class="icon" aria-hidden="true"><use href="#i-arrow-right"/></svg></button><a class="button" href="${exportLink(`/reports/${encodeURIComponent(report.id)}/export.html`)}" download>导出 HTML<svg class="icon" aria-hidden="true"><use href="#i-download"/></svg></a><button class="danger" data-del-report="${esc(report.id)}" data-report-title="${esc(report.title)}">删除快照</button></div></article>`).join('') : EmptyState('还没有复盘快照。选定来源与采集时间，生成第一份可追溯的报告。')
}
const missingReportText = '这份快照不存在或已被删除。返回报告库可用相同筛选重新生成。'
// 地址栏只决定「打开哪份报告」，从不提供报告 id：在服务端清单里找标准地址与当前地址完全一致的
// 那一份（matchReport），发往接口的 id 一律取清单里服务端返回的那一份。
// 链接失效（已删除或格式不对）时在页面内说明，不弹错误提示。
async function openReport() {
  const hash = location.hash
  showView('report', { load: false })
  const revision = ++state.reportRevision
  state.reportDispose?.(); state.reportDispose = null
  $('report-export').removeAttribute('href')
  $('report-stage').innerHTML = LoadingState('正在读取固定快照…', '正在加载不可变作品指标与评论统计快照。')
  let snapshot
  try {
    const { reports = [] } = await request('/reports')
    if (revision !== state.reportRevision || location.hash !== hash) return
    const target = matchReport(hash, reports)
    if (!target) { $('report-stage').innerHTML = EmptyState(missingReportText); return }
    snapshot = await request(`/reports/${encodeURIComponent(target.id)}`)
  } catch (error) {
    if (revision !== state.reportRevision || state.view !== 'report') return
    if (error.code === 'report_not_found') { $('report-stage').innerHTML = EmptyState(missingReportText); return }
    throw error
  }
  if (revision !== state.reportRevision || state.view !== 'report') return
  $('report-export').href = exportLink(`/reports/${encodeURIComponent(snapshot.id)}/export.html`)
  state.reportDispose = mountReport($('report-stage'), snapshot)
}

function syncJobControls() {
  document.querySelectorAll('[data-job-action]').forEach(button => setDisabled(button, jobGate.has(button.dataset.jobId) || !jobAvailableActions(jobCache.get(button.dataset.jobId)?.status).includes(button.dataset.jobAction)))
}
function invalidateJobs() { ticket('tasks'); ticket('overview'); if (jobDetailId) state.dialogRevision++ }
async function performJobAction(id, action) {
  const release = jobGate.enter(id)
  if (!release) return
  invalidateJobs(); syncJobControls()
  try {
    const result = await request(`/jobs/${encodeURIComponent(id)}${action === 'delete' ? '' : '/' + action}`, { method: action === 'delete' ? 'DELETE' : 'POST', body: {} })
    if (action === 'delete') {
      if (result.deleted !== true || result.jobId !== id) throw Error('删除结果无法确认，请刷新任务列表核对。')
      jobCache.delete(id)
      if (jobDetailId === id) { jobDetailId = null; detailModal.close(); $('detail-body').replaceChildren() }
      announce(`已删除任务记录 ${id}，已采集数据保留。`)
    } else if (action === 'retry') {
      if (!result.jobId) throw Error('请刷新采集任务，核对是否已提交新任务。')
      announce(`已提交新任务 ${result.jobId}，原失败记录保留。`)
    } else {
      if (result.job?.job_id !== id) throw Error('任务操作响应无法确认，请刷新状态核对。')
      jobCache.set(id, result.job)
      announce(`任务 ${id}：${statusLabel(result.job.status)}。`)
    }
  } finally {
    invalidateJobs()
    try {
      await loadTasks()
      if (state.view === 'overview') await loadOverview()
      if (jobDetailId === id && $('detail-dialog').open) await loadJob(id, true)
    } catch (error) { reportError(error) }
    finally { release(); syncJobControls() }
  }
}
function openJobConfirmation(job, action) {
  if (jobIntent) return
  const text = jobConfirmation(job, action)
  jobIntent = { id: job.job_id, action }
  $('job-confirm-title').textContent = text.title
  $('job-confirm-description').textContent = text.description
  $('job-confirm-ok').textContent = text.action
  $('job-confirm-error').hidden = true
  jobModal.show()
}
$('job-confirm-cancel').addEventListener('click', () => jobModal.close())
$('job-confirm-dialog').addEventListener('close', () => { jobIntent = null })
$('job-confirm-ok').addEventListener('click', event => withBusy(event.currentTarget, async () => {
  const intent = jobIntent
  if (!intent || jobGate.has(intent.id)) return
  if (!jobAvailableActions(jobCache.get(intent.id)?.status).includes(intent.action)) { $('job-confirm-error').textContent = '任务状态已变化，请关闭确认并刷新列表。'; $('job-confirm-error').hidden = false; return }
  jobModal.setBusy(true)
  let completed = false
  try { await performJobAction(intent.id, intent.action); completed = true }
  catch (error) { $('job-confirm-error').textContent = error.message; $('job-confirm-error').hidden = false; throw error }
  finally { jobModal.setBusy(false); if (completed) jobModal.close() }
}))
document.addEventListener('click', event => {
  const button = event.target.closest('button[data-job-action]')
  if (!button || button.disabled) return
  const id = button.dataset.jobId, action = button.dataset.jobAction, job = jobCache.get(id)
  if (!job || jobGate.has(id) || !jobAvailableActions(job.status).includes(action)) return
  if (action === 'delete' || action === 'terminate') openJobConfirmation(job, action)
  else withBusy(button, () => performJobAction(id, action))
})

/* ---------- 破坏性操作共用一个确认弹窗：确认后执行对应的 flow ---------- */
let deleteFlow = null
const resetConfirm = () => { deleteFlow = null }
function openConfirm({ title, description, helper, action, flow }) {
  resetConfirm()
  deleteFlow = flow
  $('confirm-dialog-title').textContent = title
  $('confirm-description').textContent = description
  $('confirm-helper').textContent = helper
  $('confirm-ok').textContent = action
  confirmModal.show()
}
// 作品删除：确认后级联删除该作品的评论/统计/来源记录并刷新当前列表。
const askConfirmWork = (id, title) => openConfirm({
  title: '删除作品？', action: '确认删除',
  helper: '将同时删除该作品的全部评论、统计与来源记录。',
  description: `将删除作品「${title || id}」及其全部评论、统计与来源记录，不可恢复。`,
  flow: async () => {
    const result = await request(`/works/${encodeURIComponent(id)}`, { method: 'DELETE' })
    announce(`已删除作品 ${result.deleted} 及其评论与统计记录。`)
    if (state.view === 'worklist') {
      // 删除已落库，刷新故障单独提示，确认弹窗仍须关闭，避免重复提交。
      await loadWorkResults(state.view).catch(reportError)
    }
  },
})
// 快照删除：只删本机固定快照，作品与评论等采集数据全部保留。
const askConfirmReport = (id, title) => openConfirm({
  title: '删除固定快照？', action: '确认删除',
  helper: '只删除这份报告快照；作品、评论等采集数据全部保留。',
  description: `将删除固定快照「${title || id}」及其导出内容，不可恢复（可随时用相同筛选重新生成）。`,
  flow: async () => {
    const result = await request(`/reports/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (result.deleted !== id) throw Error('删除结果无法确认，请刷新报告列表核对。')
    announce(`已删除固定快照「${title || id}」。作品与评论等采集数据不受影响。`)
    if (state.view === 'reports') await loadReports()
  },
})
// 评论删除：只删本机采集库里的记录，抖音平台上的评论不受影响。
// 用函数声明：createExchange() 在模块顶层就要拿到它，const 箭头函数会撞暂时性死区。
function askConfirmComment(cid, nick, body) {
  openConfirm({
    title: '删除本地评论记录？', action: '确认删除',
    helper: '只删除本机采集库里的这条记录；抖音平台上的评论不受影响，下次采集可能重新采回。',
    description: `将删除评论「${body || '(无正文)'}」（作者：${nick || '未知'}）及其子回复的本地记录，不可恢复。`,
    flow: async () => {
      const result = await request(`/comments/${encodeURIComponent(cid)}`, { method: 'DELETE' })
      announce(`已删除本地评论记录${result.children_removed ? `（含 ${result.children_removed} 条子回复）` : ''}。抖音平台上的评论不受影响。`)
      // 判据用 state.commentWorkId（是否正在看某作品的评论），不要用 detail-dialog.open。
      if (state.commentWorkId) await loadComments(state.commentWorkId)
      else await exchange.reloadComments()
    },
  })
}
function askConfirmWorkComments(workId) {
  openConfirm({
    title: '清空本作品的本地评论？', action: '确认清空',
    helper: '只删除本机采集库里的评论记录；抖音平台上的评论不受影响，下次采集可能重新采回。',
    description: `将清空作品 ${workId} 的全部本地评论记录，不可恢复。`,
    flow: async () => {
      const result = await request(`/works/${encodeURIComponent(workId)}/comments`, { method: 'DELETE' })
      announce(`已清空作品 ${result.work_id} 的 ${result.deleted} 条本地评论记录。抖音平台上的评论不受影响。`)
      await loadComments(workId)
    },
  })
}
$('confirm-cancel').addEventListener('click', () => { resetConfirm(); confirmModal.close() })
$('confirm-dialog').addEventListener('close', resetConfirm)
$('confirm-ok').addEventListener('click', event => withBusy(event.currentTarget, async () => {
  const flow = deleteFlow
  if (!flow) return
  confirmModal.setBusy(true)
  try { await flow() } finally { confirmModal.setBusy(false) }
  confirmModal.close()
}))

/* ---------- 采集后端控制：桌面壳里有桥才显示，启停走 preload 桥 ---------- */
const backendBridge = hostBridge?.backend ?? null
const canControlBackend = typeof backendBridge?.stop === 'function' && typeof backendBridge?.setEnabled === 'function'
function renderBackendControls(status) {
  if (!backendBridge) return
  $('backend-controls').hidden = false
  const enabled = status?.enabled !== false
  const running = enabled && Boolean(status?.pipeline?.healthy)
  const badgeEl = $('backend-state-badge')
  const text = !enabled ? '采集后端已停用' : running ? '采集后端运行中' : '采集后端已停止'
  badgeEl.textContent = text
  badgeEl.dataset.state = !enabled ? 'disabled' : running ? 'running' : 'stopped'
  state.backendSummary = { enabled, running, text }
  renderHeaderStatus()
  $('backend-stop').hidden = !canControlBackend || !enabled
  $('backend-start').hidden = !canControlBackend || enabled
}
async function loadBackendControls() {
  if (!backendBridge) return
  try { renderBackendControls(await backendBridge.status()) } catch { /* 桥不可用时保持原状，不打扰页面 */ }
}
if (canControlBackend) {
  // 停止走桥的语义是「停止并停用」（重启应用后不会自动拉起），仍走确认弹窗；
  // 对应地，启动必须是 setEnabled(true)：停用状态下 start() 会直接空转。
  $('backend-stop').addEventListener('click', () => openConfirm({
    title: '停止采集后端？', action: '确认停止',
    helper: '停用后无法保存项目或合成视频，请先保存草稿，等待合成结束。可在这里重新启动。',
    description: '将停止本机采集管道与采集器进程并停用后端。已采集的数据保留；重启应用后不会自动拉起，需在顶栏重新启动。',
    flow: async () => {
      await backendBridge.stop()
      await loadBackendControls()
      announce('采集后端已停止并停用。')
    },
  }))
  $('backend-start').addEventListener('click', event => withBusy(event.currentTarget, async () => {
    await backendBridge.setEnabled(true)
    await loadBackendControls()
    announce('采集后端已启动。')
  }))
}

/* ---------- 表单与页面动作 ---------- */
$('import-form').addEventListener('submit', event => {
  event.preventDefault()
  const form = event.currentTarget
  withBusy(event.submitter, async () => {
    const links = form.elements.links.value.split(/\n/).map(s => s.trim()).filter(Boolean)
    if (!links.length) throw new Error('请先输入作品链接。')
    await submitted(await request('/jobs/link-import', { method: 'POST', body: { links } }))
  })
})
$('report-form').addEventListener('submit', event => {
  event.preventDefault()
  const form = event.currentTarget
  withBusy(event.submitter, async () => {
    const body = data(form)
    validateRange(body)
    const snapshot = await request('/reports', { method: 'POST', body })
    announce('固定快照已创建。之后的数据更新不会改变这份报告。')
    location.hash = reportHash(snapshot.id)
  })
})
$('back-reports').addEventListener('click', () => navigate('reports'))
$('resume-collection').addEventListener('click', event => withBusy(event.currentTarget, async () => {
  await request('/jobs/resume', { method: 'POST', body: {} })
  await loadHealth(); announce('本地暂停已解除。请恢复所需任务或提交新任务；平台验证仍由采集助手处理。')
}))
const reload = async () => { void douyinSession.refresh(); await loadBackendControls(); await loadHealth(); await loadView() }
$('refresh-page').addEventListener('click', event => withBusy(event.currentTarget, reload))
$('version-reload').addEventListener('click', event => withBusy(event.currentTarget, reload))
$('reload-tasks').addEventListener('click', event => withBusy(event.currentTarget, loadTasks))
$('close-notice').addEventListener('click', () => { $('notice').hidden = true; clearTimeout(noticeTimer) })
$('close-error').addEventListener('click', () => { $('error-banner').hidden = true })
$('detail-close').addEventListener('click', () => detailModal.close())
$('detail-dialog').addEventListener('close', () => { jobDetailId = null; state.commentWorkId = null; state.dialogRevision++ })

$('benchmark-tray-go')?.addEventListener('click', event => withBusy(event.currentTarget, () => medStudio.openBenchmarkCompare([...benchmarkSelection])))
$('benchmark-tray-clear')?.addEventListener('click', () => { benchmarkSelection.clear(); syncBenchmarkTray() })

document.addEventListener('click', event => {
  const navBreakdown = event.target.closest('a.nav-link[data-view="breakdowns"]')
  if (navBreakdown && state.view === 'breakdowns') {
    event.preventDefault()
    void breakdowns.openList({ refresh: true }).catch(reportError)
    return
  }
  const target = event.target.closest('button[data-view],button[data-job],button[data-job-works],button[data-comments],button[data-report],button[data-work-detail],button[data-creator-work],button[data-viral-work],button[data-hook-work],button[data-benchmark-toggle],button[data-download-work],button[data-material-focus],button[data-analysis-work],button[data-clone-work],button[data-del-work],button[data-del-comment],button[data-del-work-comments],button[data-del-report]')
  if (!target) return
  if (target.dataset.benchmarkToggle) {
    const id = target.dataset.benchmarkToggle
    if (benchmarkSelection.has(id)) benchmarkSelection.delete(id)
    else if (benchmarkSelection.size >= 5) return announce('多标杆对照池最多加入 5 条作品。')
    else benchmarkSelection.add(id)
    syncBenchmarkTray()
    return
  }
  if (target.dataset.view) return navigate(target.dataset.view)
  if (target.dataset.job) return withBusy(target, () => loadJob(target.dataset.job))
  // 关键词任务的历史作品由洞察中的本地列表展示。
  if (target.dataset.jobWorks) {
    detailModal.close()
    const form = workPages.worklist.form
    form.reset()
    form.elements.keyword.value = target.dataset.jobWorks
    $('worklist-more').open = true
    commitWorkFilters('worklist')
    return navigate('worklist')
  }
  if (target.dataset.comments) return withBusy(target, () => loadComments(target.dataset.comments))
  if (target.dataset.workDetail) return withBusy(target, () => openWorkDetail(target.dataset.workDetail))
  if (target.dataset.creatorWork) return openCreator({ workId: target.dataset.creatorWork, title: target.dataset.creatorTitle })
  if (target.dataset.viralWork) {
    if ($('detail-dialog').open) { state.dialogRevision++; detailModal.close() }
    return withBusy(target, () => breakdowns.openForWork(target.dataset.viralWork, 'ai_viral', { origin: 'worklist' }))
  }
  if (target.dataset.hookWork) {
    if ($('detail-dialog').open) { state.dialogRevision++; detailModal.close() }
    return withBusy(target, () => breakdowns.openForWork(target.dataset.hookWork, 'hook', { origin: 'worklist' }))
  }
  if (target.dataset.analysisWork) return withBusy(target, () => analysis.openForWork(target.dataset.analysisWork))
  if (target.dataset.cloneWork) return withBusy(target, () => clonePlan.open({ workId: target.dataset.cloneWork, workTitle: target.dataset.cloneTitle }))
  if (target.dataset.downloadWork) return withBusy(target, () => materials.enqueue({ workId: target.dataset.downloadWork }))
  if (target.dataset.materialFocus) {
    // 详情弹窗开着时先关掉，否则跳过去看到的还是弹窗盖住的旧页面。
    if ($('detail-dialog').open) { state.dialogRevision++; detailModal.close() }
    navigate('materials')
    return materials.focusWork(target.dataset.materialFocus)
  }
  if (target.dataset.delWork) return withBusy(target, () => askConfirmWork(target.dataset.delWork, target.dataset.workTitle))
  if (target.dataset.delComment) return withBusy(target, () => askConfirmComment(target.dataset.delComment, target.dataset.commentNick, target.dataset.commentBody))
  if (target.dataset.delWorkComments) return withBusy(target, () => askConfirmWorkComments(target.dataset.delWorkComments))
  if (target.dataset.delReport) return withBusy(target, () => askConfirmReport(target.dataset.delReport, target.dataset.reportTitle))
  if (target.dataset.report) { location.hash = reportHash(target.dataset.report); return }
})

/* ---------- 导航抽屉（窄屏）、跳转主内容 ---------- */
// 抽屉打开时有遮罩挡住页面，按模态处理：焦点移入抽屉，关闭后还给「打开导航」按钮。
function setNav(open) {
  if (document.body.classList.contains('nav-open') === open) return
  document.body.classList.toggle('nav-open', open)
  $('nav-toggle').setAttribute('aria-expanded', String(open))
  $('nav-toggle').setAttribute('aria-label', open ? '关闭导航' : '打开导航')
  $('nav-backdrop').hidden = !open
  const target = open ? document.querySelector('#app-nav .nav-link[aria-current="page"]') : $('nav-toggle')
  target?.focus()
}
$('nav-toggle').addEventListener('click', () => setNav(!document.body.classList.contains('nav-open')))
$('nav-backdrop').addEventListener('click', () => setNav(false))
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]')) return
  if (event.key === 'Escape') setNav(false)
  // 抽屉开着时 Tab 只在抽屉内循环，焦点不会跑到遮罩后面的页面上。
  if (event.key !== 'Tab' || !document.body.classList.contains('nav-open')) return
  const items = [...$('app-nav').querySelectorAll('a[href], button:not([disabled])')]
  const index = items.indexOf(document.activeElement)
  if (index === -1 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
    event.preventDefault()
    ;(event.shiftKey ? items.at(-1) : items[0])?.focus()
  }
})
// 侧栏常驻后抽屉不复存在：按「打开导航」按钮是否显示来判断，断点只写在 styles.css 里。
window.addEventListener('resize', () => { if (getComputedStyle($('nav-toggle')).display === 'none') setNav(false) })
$('skip-content').addEventListener('click', () => { setNav(false); $('main-content').focus(); $('main-content').scrollIntoView() })

/* ---------- 主题跟随宿主 ---------- */
function applyTheme(scheme) {
  document.body.dataset.theme = scheme === 'dark' ? 'dark' : 'light'
  livingReportHost.setTheme(document.body.dataset.theme)
}
const prefersDark = window.matchMedia('(prefers-color-scheme: dark)')
let hostTheme = false
applyTheme(prefersDark.matches ? 'dark' : 'light')
const localTheme = event => { if (!hostTheme) applyTheme(event.matches ? 'dark' : 'light') }
prefersDark.addEventListener('change', localTheme)
const hostMessage = event => {
  if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== 'douyin:scheme' || !['light', 'dark'].includes(event.data.scheme)) return
  hostTheme = true; applyTheme(event.data.scheme)
}
window.addEventListener('message', hostMessage)
const onHashChange = () => { if (suppressHash) { suppressHash = false; return } route({ focus: true }) }
window.addEventListener('hashchange', onHashChange)

async function poll() {
  if (state.stopped || state.pollBusy || document.hidden) return
  state.pollBusy = true
  void douyinSession.refresh()
  try { await loadBackendControls(); const health = await loadHealth(); if (state.view === 'tasks') await loadTasks(); if (state.view === 'overview') await loadOverview(health); if (state.view === 'materials' && materials.isDownloading()) await materials.load(); if (state.view === 'breakdowns' && breakdowns.isActive()) await breakdowns.poll(); if (jobDetailId && $('detail-dialog').open && !jobGate.has(jobDetailId)) await loadJob(jobDetailId, true) }
  catch (error) { reportError(error) }
  finally { state.pollBusy = false }
}
// 任务页看的是进行中的任务：3 秒一轮；其他视图 10 秒。跑完一轮再排下一次，不叠加。
let timer = null
const schedulePoll = () => { timer = setTimeout(() => { void poll().finally(schedulePoll) }, state.view === 'tasks' || (state.view === 'breakdowns' && breakdowns.isActive()) || douyinSession.isPending() ? 3_000 : 10_000) }
schedulePoll()
const visibility = () => { if (!document.hidden) poll() }
document.addEventListener('visibilitychange', visibility)
window.addEventListener('pagehide', () => {
  creator?.dispose()
  exploreHost.leave(); livingReportHost.leave(); state.stopped = true; materials.dispose(); breakdowns.leave(); douyinSession.dispose(); exchange.dispose(); clearTimeout(timer); state.reportDispose?.(); detailModal.dispose(); confirmModal.dispose(); jobModal.dispose()
  state.requests.forEach(controller => controller.abort()); state.requests.clear()
  window.removeEventListener('message', hostMessage); window.removeEventListener('hashchange', onHashChange); document.removeEventListener('visibilitychange', visibility); prefersDark.removeEventListener('change', localTheme)
}, { once: true })
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })

enhanceForms()
void douyinSession.refresh()
if (parseHash()) route()
else showView('overview')
