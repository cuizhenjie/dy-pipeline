/** Pure rendering shared by the workbench and its offline HTML artifact. */
// 启动期错误捕获：CSP 禁内联脚本，钩子必须挂在本文件（依赖链最先求值且在静态白名单内）。
// 用法：页面异常后读 window.__bootErrs。离线 HTML 工具（node）无 window，自动跳过。
if (typeof window !== 'undefined') {
  window.__bootErrs = []
  window.addEventListener('error', event => window.__bootErrs.push(String(event.message || event.error)))
  ;(window.__boot ||= []).push('report-view-ok')
}
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}
export function safeWorkUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && (url.hostname === 'douyin.com' || url.hostname.endsWith('.douyin.com')) ? url.href : null } catch { return null }
}
// 统一 yyyy-MM-dd HH:mm:ss（固定上海时区，24 小时制）；与看板 formatTimestamp 保持一致。
export function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '时间未知'
  if (typeof value !== 'string' && typeof value !== 'number') return '时间无效'
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf())) return '时间无效'
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date)
  return `${day} ${clock}`
}
// 分页条：上一页/页码按钮/下一页/总数/跳页输入。scope 由调用方（app.js / exchange.js）分发到各自列表状态。
// 分页条交互绑定：渲染后逐按钮直连（不走 document 委托）。onPage(page) 由调用方分发到各自列表状态。
export function bindPager(container, { onPage }) {
  if (!container || !onPage) return
  const scope = container.querySelector('[data-pager]')?.dataset.pager
  if (!scope) return
  for (const button of container.querySelectorAll('[data-pager]')) {
    button.addEventListener('click', () => onPage(Number(button.dataset.page)))
  }
  for (const input of container.querySelectorAll('[data-pager-jump-input]')) {
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      container.querySelector(`[data-pager-jump="${CSS.escape(scope)}"]`)?.click()
    })
  }
  for (const button of container.querySelectorAll('[data-pager-jump]')) {
    button.addEventListener('click', () => {
      const input = container.querySelector(`[data-pager-jump-input="${CSS.escape(scope)}"]`)
      onPage(Number(input?.value) || 1)
    })
  }
}
export function renderPager({ offset, total, pageSize, scope }) {
  const pages = Math.max(1, Math.ceil((total || 0) / pageSize))
  const current = Math.min(pages, Math.floor((offset || 0) / pageSize) + 1)
  const nums = []
  if (pages <= 7) { for (let i = 1; i <= pages; i++) nums.push(i) }
  else {
    nums.push(1)
    if (current > 3) nums.push(null)
    for (let i = Math.max(2, current - 1); i <= Math.min(pages - 1, current + 1); i++) nums.push(i)
    if (current < pages - 2) nums.push(null)
    nums.push(pages)
  }
  const scopeAttr = escapeHtml(scope)
  const pageButtons = nums.map(n => n === null
    ? '<span class="pager-ellipsis">…</span>'
    : `<button type="button" data-pager="${scopeAttr}" data-page="${n}"${n === current ? ' class="pager-current" disabled' : ''}>${n}</button>`).join('')
  const jump = pages > 1 ? `<span class="pager-jump"><input type="number" data-pager-jump-input="${scopeAttr}" min="1" max="${pages}" value="${current}" aria-label="跳转页码"><button type="button" data-pager-jump="${scopeAttr}">跳转</button></span>` : ''
  return `<button type="button" data-pager="${scopeAttr}" data-page="${current - 1}"${current <= 1 ? ' disabled' : ''}>← 上一页</button>`
    + `<span class="pager-pages">${pageButtons}</span>`
    + `<button type="button" data-pager="${scopeAttr}" data-page="${current + 1}"${current >= pages ? ' disabled' : ''}>下一页 →</button>`
    + `<span class="pager-total">共 ${pages} 页 / ${escapeHtml(String(total || 0))} 条</span>${jump}`
}
export function explainCode(code) {
  const reasons = {
    douyin_signed_out: '工作台抖音账号已退出，请先登录',
    collector_unavailable: '本机采集器未连接，请启动或连接采集器后重试',
    request_failed: '采集请求未完成，请检查采集器连接并查看任务详情', collection_failed: '采集失败，请查看任务详情中的技术错误和说明',
    job_terminated: '任务按请求终止，此项未继续采集，已采数据保留', job_paused: '任务按请求暂停，此项等待恢复后继续采集',
    paused: '任务已按请求暂停，可恢复继续', pausing: '正在等待当前请求安全暂停', terminated: '任务已按请求终止，已采数据保留', terminating: '正在等待当前请求安全终止', interrupted: '任务已中断，可恢复继续',
    verification_required: '平台要求人工验证', login_required: '登录已失效，请重新登录', not_paired: '采集器需要重新配对',
    rate_limited: '平台暂时限流', collection_paused: '采集已暂停', queue_paused: '队列暂停，待人工恢复',
    browser_reconnect_required: '浏览器连接需要恢复', account_mismatch: '登录账号与授权账号不一致',
    session_expired: '采集会话已过期', session_rejected: '采集会话被拒绝', schema_changed: '平台数据结构有变化',
    comments_truncated: '一级评论尚未采完', comments_truncated_500: '一级评论达到本轮上限', replies_truncated: '二级回复尚未采完',
    replies_partial: '二级回复仅部分获取', reply_targets_budget_exhausted: '部分评论的回复尚未展开', search_truncated: '搜索结果仅部分获取',
    works_budget_exhausted: '作品数量达到本轮上限', search_off_topic_stop: '搜索出现推荐内容，已停止翻页',
    author_handle_missing: '发布账号抖音号未获取', author_id_missing: '发布账号 ID 未获取', author_name_missing: '发布账号昵称未获取',
    published_at_missing: '作品发布时间未获取', caption_missing: '作品文案未获取', digg_count_missing: '点赞量未获取',
    comment_count_missing: '平台评论量未获取', comment_id_unavailable: '平台评论 ID 未获取，已保留本地标识',
    comment_content_missing: '部分评论内容未获取', comment_time_missing: '评论时间未获取', comment_time_invalid: '评论时间无法识别',
    provider_caption_may_be_truncated: '上游作品文案可能被截短', provider_comment_may_be_truncated: '上游评论文本可能被截短',
    legacy_coverage_unknown: '历史数据未记录完整性', manual_retry_required: '需人工重新提交任务', process_interrupted: '服务中断，已采数据保留',
    link_parse_failed: '部分作品链接解析失败', duplicate_link: '重复链接已合并', external_filter_not_met: '作品不符合外部筛选条件',
    unknown_time: '发布时间无法确认', unknown_likes: '点赞量无法确认', detail_empty: '作品详情不可获取',
    replies_missing_parent_id: '部分回复缺少父评论关联', write_failed: '数据保存失败', sync_failed: '外部同步失败',
    event_log_failed: '采集记录写入失败', provider_blocked_before_detail: '平台限制导致详情未采集', collection_in_progress: '采集尚未结束',
    explore_search_archive: '来自作品搜索自动归档',
  }
  if (reasons[code]) return reasons[code]
  if (/budget|page_limit/.test(code)) return '达到本轮采集页数或数量上限'
  if (/cleanup/.test(code)) return '采集会话清理未完成'
  if (/request|page_failed/.test(code)) return '部分请求失败，数据可能不完整'
  return '数据状态需要核对（详见技术标记）'
}
const numberText = value => value == null || !Number.isFinite(Number(value)) ? '未获取' : Number(value).toLocaleString('zh-CN')
const sourceText = value => ({ all: '全部作品', internal: '作品导入', external: '外部关键词发现' })[value] || '未指定'
const statusText = value => ({ success: '已完成', partial: '部分采集', blocked: '已暂停', failed: '失败', unknown: '覆盖未知' })[value] || value
function figure(value, label, detail = '') {
  const numeric = typeof value === 'number' && Number.isFinite(value)
  return `<div class="review-figure"><strong${numeric ? ` data-count="${value}"` : ''}>${numberText(value)}</strong><span>${escapeHtml(label)}</span>${detail ? `<small>${escapeHtml(detail)}</small>` : ''}</div>`
}
function metric(value, label) {
  const data = value || {}
  return figure(data.value, label, `已知 ${data.knownWorks || 0} / ${data.totalWorks || 0} 个作品；缺失值不计为零`)
}

export function renderReport(snapshot) {
  if (!snapshot || snapshot.schemaVersion !== 1 || !snapshot.metrics) throw new Error('报告格式不支持，请升级插件后重试。')
  const m = snapshot.metrics
  const keywords = Array.isArray(snapshot.keywords) ? snapshot.keywords : []
  const quality = snapshot.quality || { statuses: {}, flags: [] }
  const works = Array.isArray(snapshot.works) ? snapshot.works : []
  const ranked = [...works].sort((a, b) => (b.digg_count ?? -1) - (a.digg_count ?? -1)).slice(0, 12)
  const maxKeyword = Math.max(1, ...keywords.map(k => Number(k.works) || 0))
  const title = escapeHtml(snapshot.title || '内容互动复盘')
  const range = `${snapshot.filters?.since || '全部历史'} — ${snapshot.filters?.until || '快照创建时'}`
  const nav = ['总览', '采集范围', '互动记录', '关键词', '数据质量', '作品索引']
  const section = (index, label, heading, body) => `<section class="review-chapter" id="review-chapter-${index}" data-chapter="${index}" tabindex="-1"><div class="review-kicker">${String(index + 1).padStart(2, '0')} / ${escapeHtml(label)}</div><h2>${heading}</h2>${body}</section>`
  return `<div class="review-shell"><header class="review-header"><div><span class="review-eyebrow">抖音内容复盘 · 固定数据快照</span><strong>${title}</strong></div><button type="button" data-review-print>打印 / 保存 PDF</button></header>
+    <nav class="review-nav" aria-label="报告章节">${nav.map((label, index) => `<button type="button" data-go="${index}"${index === 0 ? ' aria-current="step"' : ''}><span>${String(index + 1).padStart(2, '0')}</span>${label}</button>`).join('')}</nav>
+    <div class="review-scroll" tabindex="0" aria-label="报告正文；左右方向键切换章节，上下方向键滚动">
+      ${section(0, '固定数据快照', title, `<p class="review-lead">基于本地已采作品、互动记录与数据完整性生成。</p><div class="review-summary">${figure(m.works, '收录作品')}${figure(m.accounts, '发布账号')}</div><p class="review-scope">${escapeHtml(snapshot.scopeNote || '统计已入库数据，不代表平台全量。')}</p><dl class="review-meta"><div><dt>来源</dt><dd>${sourceText(snapshot.filters?.source)}</dd></div><div><dt>首次采集区间</dt><dd>${escapeHtml(range)}</dd></div><div><dt>快照时间</dt><dd>${escapeHtml(formatTimestamp(snapshot.createdAt))}</dd></div></dl><p class="review-footnote">这是一份内容复盘；不会把有限采集数据包装成完整年度报告。</p>`)}
+      ${section(1, '范围', '采集范围与评论覆盖', `<div class="review-grid">${figure(m.internalWorks, '内部矩阵作品', '通过作品链接导入')}${figure(m.externalWorks, '外部发现作品', '通过关键词搜索发现')}${figure(m.primaryComments, '已采一级评论')}${figure(m.replies, '已采二级回复')}</div><p class="review-scope">同一作品可同时属于内部矩阵和外部发现，两类数量不能直接相加。评论数量仅为本地保存记录。</p>`)}
+      ${section(2, '互动', '作品累计互动', `<div class="review-grid review-three">${metric(m.likes, '累计点赞量')}${metric(m.platformComments, '平台累计评论量')}${metric(m.collections, '累计收藏量')}</div><p class="review-scope">以上是所选作品在快照生成时的最新累计互动数，不是本区间新增互动量。平台评论量与本地已采评论数不是同一口径。</p><p class="review-footnote">没有历史基线，不计算增长率；未获取的字段显示“未获取”。</p>`)}
+      ${section(3, '发现', '关键词命中作品', keywords.length ? `<div class="review-bars">${keywords.map(k => `<div class="review-bar"><div><span>${escapeHtml(k.word)}</span><strong>${numberText(k.works)} 个作品</strong></div><progress max="${maxKeyword}" value="${Math.max(0, Number(k.works) || 0)}">${numberText(k.works)}</progress></div>`).join('')}</div><p class="review-scope">按已保存的命中关系计数；同一作品可命中多个词。这里不代表关键词在抖音平台的搜索量或行业份额。</p>` : '<p class="review-empty">此快照没有已保存的关键词命中关系。内部链接导入的作品可能没有关键词。</p>')}
+      ${section(4, '可信度', '数据完整性', `<div class="review-quality">${Object.entries(quality.statuses || {}).map(([key, count]) => figure(count, statusText(key))).join('')}</div>${quality.flags?.length ? `<ul class="review-flags">${quality.flags.map(flag => `<li><div>${escapeHtml(explainCode(flag.code))}<small><code>${escapeHtml(flag.code)}</code></small></div><span>${numberText(flag.count)} 个作品</span></li>`).join('')}</ul>` : '<p class="review-scope">没有记录到不完整标记；这不等于抖音平台全量可获取。</p>'}<ul class="review-limitations">${(snapshot.limitations || []).map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`)}
+      ${section(5, '追溯', '作品索引与原始依据', `${ranked.length ? `<div class="review-worklist">${ranked.map((work, index) => `<article><span class="review-rank">${String(index + 1).padStart(2, '0')}</span><div><strong>${escapeHtml(work.author_nickname || work.douyin_id || '未知账号')}</strong><p>${escapeHtml(work.caption || '无作品文案')}</p><small>ID ${escapeHtml(work.aweme_id)} · ${escapeHtml(statusText(work.collection_status || 'unknown'))}</small></div><div class="review-workmetric"><strong>${numberText(work.digg_count)}</strong><small>累计点赞</small>${safeWorkUrl(work.url) ? `<a href="${escapeHtml(safeWorkUrl(work.url))}" target="_blank" rel="noopener noreferrer">查看原作品 ↗</a>` : '<small>原链接不可用</small>'}</div></article>`).join('')}</div><p class="review-footnote">按已知累计点赞排序，展示前 ${ranked.length} 个作品；快照共 ${works.length} 个作品。</p>` : '<p class="review-empty">没有符合筛选条件的作品。空快照没有可推导的互动结论。</p>'}<details><summary>快照标识与完整作品索引</summary><p class="review-id">${escapeHtml(snapshot.id)}</p><div class="review-table-wrap"><table><thead><tr><th>作品 ID</th><th>账号</th><th>文案</th><th>状态</th></tr></thead><tbody>${works.map(w => `<tr><td>${escapeHtml(w.aweme_id)}</td><td>${escapeHtml(w.author_nickname || w.douyin_id)}</td><td>${escapeHtml(w.caption)}</td><td>${escapeHtml(statusText(w.collection_status || 'unknown'))}</td></tr>`).join('')}</tbody></table></div></details>`)}
+    </div><footer class="review-footer"><span data-review-position aria-live="polite">01 / 06</span><span>滚动阅读 · 方向键切换章节 · 数据固定于快照</span><div><button type="button" data-review-prev aria-label="上一章">←</button><button type="button" data-review-next aria-label="下一章">→</button></div></footer></div>`.replace(/^\+/gm, '')
}

export function mountReport(root, snapshot) {
  root.innerHTML = renderReport(snapshot)
  const scroll = root.querySelector('.review-scroll')
  const sections = [...root.querySelectorAll('[data-chapter]')]
  const buttons = [...root.querySelectorAll('[data-go]')]
  const media = window.matchMedia('(prefers-reduced-motion: reduce)')
  let current = 0, disposed = false
  const frames = new Set(), animated = new Set()
  function animate(section) {
    for (const node of section.querySelectorAll('[data-count]')) {
      if (animated.has(node)) continue
      animated.add(node)
      const end = Number(node.dataset.count)
      if (media.matches || end === 0) continue
      const start = performance.now()
      const draw = now => {
        if (disposed || media.matches) { node.textContent = numberText(end); return }
        const progress = Math.min(1, (now - start) / 720)
        node.textContent = numberText(Math.round(end * (1 - (1 - progress) ** 3)))
        if (progress < 1) { const id = requestAnimationFrame(time => { frames.delete(id); draw(time) }); frames.add(id) }
      }
      draw(start)
    }
  }
  function activate(index) {
    current = index
    buttons.forEach((button, i) => i === index ? button.setAttribute('aria-current', 'step') : button.removeAttribute('aria-current'))
    root.querySelector('[data-review-position]').textContent = `${String(index + 1).padStart(2, '0')} / 06`
    root.querySelector('[data-review-prev]').disabled = index === 0
    root.querySelector('[data-review-next]').disabled = index === sections.length - 1
    animate(sections[index])
  }
  function go(index, focus = false) {
    const safe = Math.max(0, Math.min(sections.length - 1, index))
    const section = sections[safe]
    scroll.scrollTo({ top: section.offsetTop - sections[0].offsetTop, behavior: media.matches ? 'instant' : 'smooth' })
    activate(safe)
    if (focus) section.focus({ preventScroll: true })
  }
  const click = event => {
    const target = event.target.closest('button')
    if (!target || !root.contains(target)) return
    if (target.dataset.go !== undefined) go(Number(target.dataset.go), true)
    if (target.hasAttribute('data-review-prev')) go(current - 1, true)
    if (target.hasAttribute('data-review-next')) go(current + 1, true)
    if (target.hasAttribute('data-review-print')) window.print()
  }
  const keydown = event => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable || event.altKey || event.ctrlKey || event.metaKey) return
    if (['ArrowRight', 'PageDown'].includes(event.key)) { event.preventDefault(); go(current + 1, true) }
    if (['ArrowLeft', 'PageUp'].includes(event.key)) { event.preventDefault(); go(current - 1, true) }
    if (event.key === 'Home') { event.preventDefault(); go(0, true) }
    if (event.key === 'End') { event.preventDefault(); go(sections.length - 1, true) }
  }
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0]
    if (visible) activate(Number(visible.target.dataset.chapter))
  }, { root: scroll, threshold: [0.25, 0.5, 0.75] }) : null
  sections.forEach(section => observer?.observe(section))
  const reduce = () => {
    if (!media.matches) return
    frames.forEach(cancelAnimationFrame); frames.clear()
    root.querySelectorAll('[data-count]').forEach(node => { node.textContent = numberText(Number(node.dataset.count)) })
  }
  media.addEventListener('change', reduce)
  root.addEventListener('click', click)
  root.addEventListener('keydown', keydown)
  activate(0)
  return () => {
    disposed = true; observer?.disconnect(); frames.forEach(cancelAnimationFrame); frames.clear()
    media.removeEventListener('change', reduce)
    root.removeEventListener('click', click); root.removeEventListener('keydown', keydown)
  }
}
