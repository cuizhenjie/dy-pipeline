import { escapeHtml, explainCode } from './report-view.js'

// 徽标语义：info = 进行中，ok = 正常完成，warn = 需要留意，bad = 失败，neutral = 无状态含义。
const states = {
  pausing: ['正在暂停', 'warn'], paused: ['已暂停', 'warn'], terminating: ['正在终止', 'warn'], terminated: ['已终止', 'neutral'],
  queued: ['排队中', 'neutral'], pending: ['待处理', 'neutral'], resolved: ['已识别链接', 'ok'], running: ['采集中', 'info'], success: ['已完成', 'ok'],
  partial: ['部分采集', 'warn'], blocked: ['采集受阻', 'warn'], failed: ['失败', 'bad'], unknown: ['覆盖未知', 'neutral'],
  interrupted: ['已中断', 'warn'], skipped: ['已跳过', 'neutral'], enabled: ['已启用', 'ok'], disabled: ['已停用', 'neutral'],
}
export function statusLabel(status) { return (states[status] || ['状态待核对'])[0] }
export function Badge(status) {
  const [label, tone] = states[status] || ['状态待核对', 'neutral']
  return `<span class="badge ${tone}" title="${escapeHtml(status)}">${label}</span>`
}
export function Reason(code) {
  return `<span class="reason" title="${escapeHtml(code)}">${escapeHtml(explainCode(code))}</span>`
}
// 空状态图标取自 index.html 的内联 SVG 雪碧图（#i-empty），不使用 emoji。
export function EmptyState(text, { columns } = {}) {
  const content = `<div class="empty-state" role="status"><svg class="icon empty-icon" aria-hidden="true"><use href="#i-empty"/></svg><p>${escapeHtml(text)}</p></div>`
  return columns ? `<tr><td colspan="${columns}">${content}</td></tr>` : content
}
export function LoadingState(title, detail = '', { steps = [], activeStep = 0, progressStage = '', meta = '' } = {}) {
  const barClass = progressStage ? `progress-bar is-stage-${escapeHtml(progressStage)}` : 'progress-bar is-indeterminate'
  const stepList = steps.length
    ? `<ol class="progress-steps">${steps.map((label, idx) => {
      const cls = idx < activeStep ? 'is-done' : idx === activeStep ? 'is-active' : 'is-pending'
      return `<li class="progress-step ${cls}">${escapeHtml(label)}</li>`
    }).join('')}</ol>`
    : ''
  return `<div class="loading-panel" role="status" aria-live="polite">
    <span class="loading-spinner" aria-hidden="true"></span>
    <strong class="loading-panel-title">${escapeHtml(title)}</strong>
    ${detail ? `<p class="loading-panel-detail">${escapeHtml(detail)}</p>` : ''}
    <div class="progress-track"><span class="${barClass}"></span></div>
    ${meta ? `<small class="loading-panel-meta">${escapeHtml(meta)}</small>` : ''}
    ${stepList}
  </div>`
}
export function Table(body, html) {
  body.innerHTML = html
  const table = body.closest('table')
  if (table) { table.classList.add('data-table'); table.querySelectorAll('th').forEach(th => th.setAttribute('scope', 'col')) }
}
let fieldSerial = 0
export function Field(label) {
  const control = label.querySelector('input:not([type=hidden]),select,textarea')
  if (!control) return
  label.classList.add('field')
  if (!control.id || (control.ownerDocument?.getElementById(control.id) && control.ownerDocument.getElementById(control.id) !== control)) {
    let id
    do { id = `douyin-field-${++fieldSerial}` } while (control.ownerDocument?.getElementById(id))
    control.id = id
  }
  label.htmlFor = control.id
  control.classList.add('field-control')
}
export function PageHeader(element) { element.classList.add('page-heading'); element.querySelector('h1')?.setAttribute('tabindex', '-1') }
export function enhanceForms(scope = document) { scope.querySelectorAll('label').forEach(Field); scope.querySelectorAll('.page-title').forEach(PageHeader) }
export function StatCard({ value, label, description }) {
  const known = typeof value === 'number' && Number.isFinite(value)
  return `<article class="stat-card"><span class="stat-label">${escapeHtml(label)}</span><strong${known ? ` data-metric="${value}"` : ''}>${known ? value.toLocaleString('zh-CN') : '未获取'}</strong><small>${escapeHtml(description)}</small></article>`
}
export function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '时间未知'
  if (typeof value !== 'string' && typeof value !== 'number') return '时间无效'
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf())) return '时间无效'
  // 统一 yyyy-MM-dd HH:mm:ss（固定上海时区，24 小时制）
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date)
  return `${day} ${clock}`
}
export function CommentCard(comment, knownIds = new Set()) {
  const isReply = Boolean(comment.parent_cid || comment.reply_to_comment_id || comment.reply_to_name || (comment.root_comment_id && comment.root_comment_id !== comment.cid))
  const thread = comment.root_comment_id || comment.parent_cid || (isReply ? null : comment.cid)
  const target = [comment.reply_to_name ? `名称：${comment.reply_to_name}` : null, comment.reply_to_comment_id ? `评论 ID：${comment.reply_to_comment_id}` : null].filter(Boolean).join(' · ')
  const likes = typeof comment.likes === 'number' && Number.isFinite(comment.likes) ? comment.likes.toLocaleString('zh-CN') : '未获取'
  return `<article class="comment-item${isReply ? ' reply' : ''}"><header><strong>${escapeHtml(comment.author_nickname || comment.author_douyin_id || '未知评论者')}</strong><span class="tag">${isReply ? '二级回复' : '一级评论'}</span></header><p>${escapeHtml(comment.content || '内容未获取')}</p><small>${formatTimestamp(comment.published_at)} · 点赞 ${likes}</small><small class="mono">平台评论 ${escapeHtml(comment.platform_cid || '未获取')} · 本地记录 ${escapeHtml(comment.cid || '未获取')}</small><small>所属评论线程：${escapeHtml(thread || '未获取')}${isReply && thread && !knownIds.has(thread) ? '（一级评论未采到）' : ''}</small><small>实际回复对象：${isReply ? escapeHtml(target || '未获取，不能推断为线程首评') : '不适用（一级评论）'}</small>${comment.parent_cid ? `<small class="mono">存储父评论 ID：${escapeHtml(comment.parent_cid)}</small>` : ''}</article>`
}
export function TaskItemLabel(item) {
  const match = String(item.item_key || '').match(/^input:(\d+)$/)
  return match ? `链接解析 · 第 ${Number(match[1]) + 1} 条` : '作品采集结果'
}
export function Modal(dialog) {
  const heading = dialog.querySelector('h2')
  if (heading) { if (!heading.id) heading.id = `${dialog.id}-title`; dialog.setAttribute('aria-labelledby', heading.id) }
  dialog.setAttribute('aria-modal', 'true')
  let previous = null, busy = false, releases = []
  const cancel = event => { if (busy) event.preventDefault() }
  const close = () => { busy = false; if (previous?.isConnected) previous.focus() }
  const outside = event => {
    if (busy || event.target !== dialog) return
    const rect = dialog.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close()
  }
  dialog.addEventListener('cancel', cancel); dialog.addEventListener('close', close); dialog.addEventListener('click', outside)
  return {
    show() {
      if (dialog.open) return
      previous = document.activeElement
      // showModal 在个别宿主环境（沙箱 iframe / 老内核）会抛错；降级为 open 属性直显，保证确认框可见。
      try { dialog.showModal() } catch { dialog.setAttribute('open', '') }
    },
    close() { if (!busy) dialog.close() },
    setBusy(value) {
      if (busy === value) return
      busy = value; dialog.setAttribute('aria-busy', String(value))
      if (value) releases = [...dialog.querySelectorAll('button')].map(beginBusy).filter(Boolean)
      else { releases.forEach(release => release()); releases = [] }
    },
    dispose() { dialog.removeEventListener('cancel', cancel); dialog.removeEventListener('close', close); dialog.removeEventListener('click', outside); dialog.close() },
  }
}

// Keep application state separate from temporary asynchronous button locking.
const busyButtons = new WeakMap()
export function setDisabled(button, disabled) {
  const busy = busyButtons.get(button)
  if (busy) busy.disabled = Boolean(disabled)
  button.disabled = Boolean(disabled) || Boolean(busy)
}
export function beginBusy(button) {
  if (!button) return () => {}
  if (button.disabled || busyButtons.has(button)) return null
  const state = { disabled: button.disabled }
  busyButtons.set(button, state)
  button.disabled = true
  button.setAttribute('aria-busy', 'true')
  return () => {
    if (busyButtons.get(button) !== state) return
    busyButtons.delete(button)
    button.disabled = state.disabled
    button.removeAttribute('aria-busy')
  }
}

const jobOperations = {
  queued: ['pause', 'terminate'], running: ['pause', 'terminate'], pausing: ['terminate'],
  paused: ['resume', 'terminate'], interrupted: ['resume', 'terminate'], blocked: ['resume', 'terminate'],
  success: ['delete'], partial: ['delete'], failed: ['retry', 'delete'], terminated: ['delete'],
}
export function jobAvailableActions(status) { return Object.hasOwn(jobOperations, status) ? [...jobOperations[status]] : [] }
export function JobControls(job, pending = false) {
  const labels = { retry: '重新采集', pause: '暂停', resume: '恢复', terminate: '终止', delete: '删除记录' }
  return `<div class="cell-actions job-controls">${jobAvailableActions(job.status).filter(action => action !== 'retry' || job.params).map(action => `<button type="button" data-job-action="${action}" data-job-id="${escapeHtml(job.job_id)}"${pending ? ' disabled' : ''}${['terminate','delete'].includes(action) ? ' class="danger"' : ''}>${labels[action]}</button>`).join('')}</div>`
}
export function jobConfirmation(job, action) {
  if (!['terminate','delete'].includes(action)) throw Error('该操作不需要破坏性确认')
  const name = action === 'delete' ? '删除任务记录' : '终止任务'
  const consequence = action === 'delete' ? '仅删除任务记录和任务明细，已采集的作品、评论与报告保留。' : '停止该任务后不能恢复。当前请求可能需要完成后才会停止；已采集的作品、评论与报告保留。'
  return { title: `${name}？`, action: name, description: `任务 ${job.job_id} · ${job.target || '未指定目标'}。${consequence}` }
}
export function createJobOperationGate() {
  const pending = new Set()
  return { has: id => pending.has(id), enter(id) { if (pending.has(id)) return null; pending.add(id); let done = false; return () => { if (!done) { done = true; pending.delete(id) } } } }
}

export async function readJobOrMissing(load, id) {
  try { return await load(`/jobs/${encodeURIComponent(id)}`) }
  catch (error) { if (error.status === 404) return null; throw error }
}

export function isJobControlCode(code) { return ['paused','pausing','terminated','terminating'].includes(code) }
export function jobTimePoint(job) {
  const status = job.status
  if (status === 'paused') return { label: '暂停于', value: formatTimestamp(job.finished_at) }
  if (status === 'pausing') return { label: '暂停进度', value: '等待当前请求安全暂停' }
  if (status === 'interrupted') return { label: '中断于', value: formatTimestamp(job.finished_at) }
  if (status === 'blocked') return { label: '受阻于', value: formatTimestamp(job.finished_at) }
  if (status === 'terminating') return { label: '终止进度', value: '等待当前请求安全终止' }
  if (['success','partial','failed','terminated'].includes(status)) return { label: '结束', value: formatTimestamp(job.finished_at) }
  return { label: '进度', value: '尚未结束' }
}

export function taskItemWorkId(item) {
  return item.work_id || item.aweme_id || item.target || (/^\d{1,30}$/.test(String(item.item_key || '')) ? String(item.item_key) : '尚无作品 ID')
}
