import { escapeHtml as esc, safeWorkUrl, renderPager, bindPager } from './report-view.js'
import { setDisabled, Badge, EmptyState, Table, enhanceForms, Modal, CommentCard, formatTimestamp } from './components.js'
const $ = id => document.getElementById(id)
const values = form => Object.fromEntries([...new FormData(form)].filter(([,v]) => typeof v === 'string' && v.trim()).map(([k,v]) => [k,v.trim()]))
const count = v => v == null ? '未获取' : Number(v).toLocaleString('zh-CN')
// 导出文件名与管道侧 comments-full-<date>.csv 保持一致：日期取 Asia/Shanghai 当天（与看板其它时间戳同一时区）。
export function commentsExportFileName(date = new Date()) {
  const moment = date instanceof Date && Number.isFinite(date.valueOf()) ? date : new Date()
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(moment)
  return `comments-full-${day}.csv`
}
// 导出链接：只带筛选条件，不带分页参数 —— 导出的是「全部筛选结果」，不是当前这一页。
export function commentsExportUrl(params = {}) {
  const filters = { ...params }
  delete filters.limit
  delete filters.offset
  return `/douyin-pipeline/api/comments?${new URLSearchParams({...filters,format:'fullcsv'})}`
}
const option = (value, label, selected = '') => `<option value="${esc(value)}" ${String(value) === String(selected) ? 'selected' : ''}>${esc(label)}</option>`
const metricNames = { digg_count:'点赞量', comment_count:'评论量', share_count:'分享量', collect_count:'收藏量', last_collected_at:'最近采集时间', collection_status:'采集状态', incomplete_flags:'不完整原因', aweme_id:'作品 ID', url:'标准作品链接' }
const stateNames = { valid:'有效', invalid:'无效', duplicate:'重复源行', preview:'待提交', committed:'已提交采集', ready:'待回传', updated:'已回传', unmatched:'未匹配', skipped:'已跳过', failed:'失败', uncertain:'结果待核对', conflict:'内容冲突', completed:'已完成', partial:'部分完成', executing:'执行中' }
export function statusLabel(value) { return stateNames[value] || '状态待核对' }
export function importStatusLabel(batch) { return batch.jobDeleted ? '任务已删除（已采数据保留）' : statusLabel(batch.status) }
export function mappingOptions(columns, selected) { return option('', '不映射') + columns.map(c => option(c.key || c.id, c.label || c.name, selected)).join('') }
export function writebackFieldAllowed(key, field) { const type = Number(field.type); return key === 'url' ? [1,15].includes(type) : ['aweme_id','collection_status','incomplete_flags'].includes(key) ? type === 1 : key === 'last_collected_at' ? [1,5].includes(type) : type === 2 }
export function createExchange({ request, withBusy, announce, reportError, showView, askConfirmComment }) {
  const selected = new Set(), pages = { accounts:0, comments:0 }, totals = {}, revisions = {}
  const PAGE_SIZE = { accounts: 30, comments: 100 }
  let disposed = false, preview = null, sourceSchema = null, writeSchema = null, writePlan = null, importId = null, activeView = null
  const modal = Modal($('writeback-dialog'))
  const ticket = key => (revisions[key] = (revisions[key] || 0) + 1)
  const current = (key, n) => !disposed && revisions[key] === n
  const post = (path, body = {}) => request(path, { method:'POST', body })
  const bind = (id, event, fn) => $(id).addEventListener(event, fn)
  const submit = (id, fn) => bind(id, 'submit', event => { event.preventDefault(); const form = event.currentTarget; withBusy(event.submitter, () => fn(form)) })
  function selection() {
    const summary = $('selected-summary')
    if (!summary) return
    summary.textContent = `已选 ${selected.size} 个（跨页保留）`
    const writeback = $('open-writeback')
    if (writeback) setDisabled(writeback, !selected.size)
  }
  function fillTables(node, schema, callback) {
    node.replaceChildren()
    if (!schema.tables?.length) return
    node.innerHTML = `<label>数据表<select>${option('', '请选择数据表')}${schema.tables.map(t => option(t.id,t.name,schema.target?.tableId)).join('')}</select></label>`
    node.querySelector('select').addEventListener('change', event => { if (event.target.value) withBusy(null, () => callback(event.target.value)) })
    enhanceForms(node)
  }
  async function readSourceSchema(tableId) {
    const revision = ticket('source'), url = $('bitable-import').elements.url.value.trim()
    $('read-bitable').hidden = true; sourceSchema = null
    const result = await post('/bitable/schema', {url,...(tableId ? {tableId}: {})})
    if (!current('source',revision)) return
    sourceSchema = result
    fillTables($('import-tables'),result,readSourceSchema)
    $('read-bitable').hidden = !result.target || result.needsTable
  }
  bind('bitable-import','input', () => { ticket('source'); sourceSchema = null; $('read-bitable').hidden = true })
  submit('bitable-import', () => readSourceSchema())
  bind('read-bitable','click', event => withBusy(event.currentTarget, async () => {
    if (!sourceSchema?.target) throw Error('请先选择数据表。')
    const revision = ticket('import')
    const result = await post('/imports/bitable/preview', {url:sourceSchema.target.url,tableId:sourceSchema.target.tableId})
    if (current('import',revision)) renderImport(result)
  }))
  submit('excel-import', async form => {
    const file = form.elements.file.files[0]
    if (!file || !/\.xlsx$/i.test(file.name) || file.size > 2 * 1024 * 1024 || !file.size) throw Error('请选择不超过 2 MiB 的 .xlsx 文件。')
    const revision = ticket('import')
    const base64 = await new Promise((resolve,reject) => { const reader = new FileReader(); reader.onerror = () => reject(Error('文件读取失败。')); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.readAsDataURL(file) })
    const header = form.elements.headerRow.value.trim()
    if (header && (!/^\d+$/.test(header) || Number(header) < 1 || Number(header) > 50)) throw Error('表头行应为 1–50 的整数，留空自动识别。')
    const result = await post('/imports/excel/preview',{filename:file.name,contentBase64:base64,...(header ? {headerRow:Number(header)}:{})})
    if (current('import',revision)) renderImport(result)
  })
  function renderImport(result) {
    preview = result
    const node = $('import-preview'), c = result.counts || {}
    node.hidden = false
    node.innerHTML = `<div class="card-heading"><h2>${esc(result.filename || '导入预览')}</h2><span class="badge">${importStatusLabel(result)}</span></div><p>批次 ${esc(result.id)} · 到期 ${formatTimestamp(result.expiresAt)}</p><form id="remap-form" class="filter-form"><label>作品 ID 列<select name="workId">${mappingOptions(result.columns || [],result.mapping?.workId)}</select></label><label>分享链接 / 作品链接列<select name="workUrl">${mappingOptions(result.columns || [],result.mapping?.workUrl)}</select></label>${result.sheets ? `<label>工作表<select name="sheet">${result.sheets.map(s => option(s,s,result.sheet)).join('')}</select></label><label>表头行<input name="headerRow" type="number" min="1" max="50" value="${esc(result.headerRow || 1)}"></label>` : ''}<button>按字段映射重新预览</button></form><div class="scope-note">源行 ${count(c.total)} · 有效 ${count(c.valid)} · 无效 ${count(c.invalid)} · 重复 ${count(c.duplicates)} · 唯一作品 ${count(c.uniqueWorks)}<p>预览仅解析链接，不采集作品。提交后请求抖音；这些作品退出旧自动回写，后续通过显式回传更新表格。</p></div><div class="table-wrap"><table><thead><tr><th>源行 / 记录</th><th>解析作品 ID</th><th>标准链接</th><th>校验</th></tr></thead><tbody>${(result.rows || []).map(row => `<tr><td>第 ${esc(row.rowNumber)} 行<small>${esc(row.recordId || '')}</small></td><td class="mono">${esc(row.workId || '未解析')}</td><td>${safeWorkUrl(row.url) ? `<a href="${esc(safeWorkUrl(row.url))}" target="_blank" rel="noopener noreferrer">标准作品链接 ↗</a>` : '未解析'}</td><td>${statusLabel(row.status)}<small>${esc(row.reason || '')}${row.duplicateOf != null ? ` · 重复于第 ${esc(row.duplicateOf)} 行` : ''}</small></td></tr>`).join('') || EmptyState('没有源行',{columns:4})}</tbody></table></div><div class="card-actions"><button id="commit-import" class="primary" ${result.jobDeleted ? 'hidden':''} ${!c.uniqueWorks || result.status === 'committed' ? 'disabled':''}>${result.status === 'committed' ? '已提交采集' : `提交 ${count(c.uniqueWorks)} 个唯一作品采集`}</button>${result.kind === 'bitable' ? '<button id="fill-resolved">回填解析结果</button>':''}${result.jobDeleted ? `<span>原任务 ${esc(result.deletedJobId || '记录')} 已删除；本批次仍保留源行和解析结果，可继续回填原表。</span>` : result.jobId ? `<span>任务 ${esc(result.jobId)}</span>`:''}</div><p class="helper">回填解析结果仅写入所选 ID / 标准链接列，可在采集前执行；原分享列不覆盖。</p>`
    enhanceForms(node)
    submit('remap-form', async form => {
      const v = values(form), revision = ticket('import'), id = result.id
      const next = await post(`/imports/${encodeURIComponent(id)}/remap`,{mapping:{...(v.workId ? {workId:v.workId}:{}),...(v.workUrl ? {workUrl:v.workUrl}:{})},...(v.sheet ? {sheet:v.sheet,headerRow:Number(v.headerRow || 1)}:{})})
      if (current('import',revision)) renderImport(next)
    })
    bind('commit-import','click', event => withBusy(event.currentTarget, async () => { const output = await post(`/imports/${encodeURIComponent(result.id)}/commit`); announce(`已提交采集任务 ${output.jobId}，错误与重复源行仍保留在批次中。`); renderImport(await request(`/imports/${encodeURIComponent(result.id)}`)); await history() }))
    if ($('fill-resolved')) bind('fill-resolved','click', () => openWriteback(result))
  }
  async function history() {
    const revision = ticket('history'), result = await request('/imports')
    if (!current('history',revision)) return
    $('import-history').innerHTML = result.imports?.length ? result.imports.map(row => `<div class="job-row"><div><strong>${esc(row.filename || row.kind || '导入批次')}</strong><p>${formatTimestamp(row.createdAt)} · ${importStatusLabel(row)}</p><small>${esc(row.id)}</small></div><button data-import="${esc(row.id)}">查看源行</button></div>`).join('') : EmptyState('还没有导入批次。')
  }
  // 评论列表的可搜索下拉：作品标题 → workId，账号 → account（后端按抖音号/昵称/uid 匹配）。
  // 数据源为管道真实接口；输入时本地过滤，选中后同步隐藏字段参与查询。
  const commentOptions = { works: new Map(), accounts: new Map(), loaded: false }
  async function fillCommentOptions() {
    try {
      const works = await request('/works?limit=1000').then(result => result.works || [], () => [])
      const accounts = await request('/accounts?limit=1000').then(result => result.accounts || [], () => [])
      commentOptions.works.clear(); commentOptions.accounts.clear()
      for (const w of works) {
        const title = String(w.caption || '').replace(/\s+/g, ' ').trim().slice(0, 50) || '(无文案)'
        const key = `${title} · @${w.douyin_id || w.author_nickname || w.aweme_id}`
        commentOptions.works.set(key, w.aweme_id)
      }
      for (const a of accounts) {
        const key = a.douyin_id ? `@${a.douyin_id}（${a.nickname || '未知昵称'}）` : (a.nickname || a.sec_uid || '')
        if (key) commentOptions.accounts.set(key, a.douyin_id || a.nickname || a.sec_uid)
      }
      renderOptionList('work-title-options', commentOptions.works, '')
      renderOptionList('account-options', commentOptions.accounts, '')
      commentOptions.loaded = true
    } catch { /* 选项加载失败不影响手动输入查询。 */ }
  }
  function renderOptionList(datalistId, source, query) {
    const node = $(datalistId); if (!node) return
    const queryText = String(query || '').toLowerCase()
    let count = 0
    node.replaceChildren(...[...source.entries()].filter(([label]) => !queryText || label.toLowerCase().includes(queryText))
      .slice(0, 80).map(([label]) => { const opt = document.createElement('option'); opt.value = label; return opt }))
    void count
  }
  function bindCommentOptionInputs() {
    if (commentOptions.bound) return; commentOptions.bound = true
    for (const [inputId, datalistId, source] of [['workTitle','work-title-options',commentOptions.works],['accountName','account-options',commentOptions.accounts]]) {
      const input = $(inputId); if (!input) continue
      input.addEventListener('input', () => renderOptionList(datalistId, source, input.value))
      input.addEventListener('change', () => {
        const hit = source.get(input.value)
        const hidden = input.closest('form')?.querySelector(inputId === 'workTitle' ? '[name="workId"]' : '[name="account"]')
        if (hidden) hidden.value = hit ?? ''
      })
    }
  }
  async function list(kind) {
    const size = PAGE_SIZE[kind]
    const revision = ticket(kind), params = {...values($(kind + '-filter')),limit:String(size),offset:String(pages[kind])}
    if (params.since && params.until && params.since > params.until) throw Error('开始日期不能晚于截止日期。')
    if (kind === 'comments') { // 下拉显示值翻译为真实过滤值：未命中精确映射时按原文交给后端模糊匹配
      if (params.workTitle) { const workId = commentOptions.works.get(params.workTitle); delete params.workTitle; if (workId) params.workId = workId }
      if (params.accountName) { const account = commentOptions.accounts.get(params.accountName); delete params.accountName; if (account) params.account = account }
    }
    const result = await request(`/${kind}?${new URLSearchParams(params)}`)
    if (!current(kind,revision)) return
    totals[kind] = result.total || 0
    $(kind + '-summary').textContent = `匹配 ${count(totals[kind])} 条 · 当前第 ${Math.floor(pages[kind]/size)+1} 页`
    $(kind + '-pagination').innerHTML = renderPager({ offset: pages[kind], total: totals[kind], pageSize: size, scope: kind })
    bindPager($(kind + '-pagination'), { onPage: page => { pages[kind] = (Math.min(Math.max(1, Math.ceil((totals[kind] || 0) / size)), Math.max(1, page)) - 1) * size; return list(kind) } })
    if (kind === 'accounts') {
      Table($('accounts-rows'),result.accounts?.length ? result.accounts.map(a => `<tr><td><strong>${esc(a.nickname || '未知昵称')}</strong><small>${esc(a.douyin_id || '抖音号未获取')}</small><small class="mono">${esc(a.sec_uid || '')}</small></td><td class="num">${count(a.follower_count)}</td><td class="num">${count(a.works_count)}</td><td class="num">${count(a.digg_count)} / ${count(a.comment_count)} / ${count(a.share_count)}<small><span class="nowrap">已知作品覆盖：</span>${count(a.known_digg_count)} / ${count(a.known_comment_count)} / ${count(a.known_share_count)}</small></td><td>${formatTimestamp(a.last_collected_at)}</td></tr>`).join('') : EmptyState('没有匹配的博主。',{columns:5}))
    } else {
      // href 与 download 一起更新：download 属性会覆盖响应头里的文件名，两处必须同步，
      // 筛选条件变化后不会拿到名不副实的文件（文件名与内容不一致）。
      const exportLink = $('comments-export')
      exportLink.href = commentsExportUrl(params)
      exportLink.download = commentsExportFileName()
      const rows = result.comments || []
      const groups = new Map()
      for (const row of rows) {
        const key = row.work_id || '未分组'
        if (!groups.has(key)) groups.set(key, { caption: row.work_caption || '', nickname: row.work_author_nickname || '未知作者', rows: [] })
        groups.get(key).rows.push(row)
      }
      // 行内只留「删除本地记录」；「作品详情」是分组级动作，放在分组标题右侧。
      const commentRow = row => `<tr><td class="cell-comment"><p>${esc(row.content || '(无文字内容)')}</p><small${row.published_at ? ` title="${esc(row.published_at)}"` : ''}>${formatTimestamp(row.published_at)}${row.parent_cid ? ' · 回复' : ''}</small></td><td><strong>${esc(row.author_nickname || '未知用户')}</strong><small class="mono">${esc(row.author_douyin_id || '抖音号未获取')}</small></td><td class="cell-id mono">${esc(row.platform_cid || row.cid || '')}</td><td><div class="cell-actions"><button type="button" class="danger" data-del-comment="${esc(row.cid || '')}" data-comment-nick="${esc(row.author_nickname || '')}" data-comment-body="${esc((row.content || '').slice(0, 40))}">删除本地记录</button></div></td></tr>`
      $('comments-rows').innerHTML = rows.length ? [...groups.entries()].map(([workId, group], index) => {
        const replies = group.rows.filter(row => row.parent_cid).length
        const title = group.caption.trim().slice(0, 36) || `作品 ${workId}`
        const detail = workId === '未分组' ? '' : `<button type="button" data-work-detail="${esc(workId)}">作品详情</button>`
        return `<details class="comment-group"${index === 0 ? ' open' : ''}><summary><span class="comment-group-title" title="${esc(`作品 ${workId}`)}">${esc(title)}</span><span class="helper">${esc(group.nickname)}</span><span class="helper">${group.rows.length} 条（回复 ${replies}）</span><span class="cell-actions comment-group-actions">${detail}</span></summary><div class="table-wrap"><table class="data-table table-fixed comment-table"><thead><tr><th>评论内容</th><th class="col-author">评论人</th><th class="col-id">评论 ID</th><th class="col-delete">操作</th></tr></thead><tbody>${group.rows.map(commentRow).join('')}</tbody></table></div></details>`
      }).join('') : EmptyState('没有匹配的本地评论。')
    }
  }
  // 分组标题里的按钮只触发自身动作，不切换分组展开状态。
  $('comments-rows').addEventListener('click', event => { if (event.target.closest('summary button')) event.preventDefault() })
  for (const kind of ['accounts','comments']) submit(kind+'-filter', () => { pages[kind] = 0; return list(kind) })
  async function readWriteSchema(tableId) {
    const revision = ticket('writeSchema'), url = $('writeback-target').elements.url.value.trim()
    writeSchema = null; writePlan = null; $('writeback-fields').replaceChildren(); $('writeback-preview').replaceChildren()
    const result = await post('/bitable/schema',{url,...(tableId ? {tableId}:{})})
    if (!current('writeSchema',revision)) return
    writeSchema = result
    fillTables($('writeback-tables'),result,readWriteSchema)
    if (!result.target || result.needsTable) return
    const fields = result.fields || [], keys = importId ? Object.keys(metricNames) : Object.keys(metricNames).filter(k => !['aweme_id','url'].includes(k))
    const sourceShare = importId && preview?.id === importId ? preview.mapping?.workUrl : null
    $('writeback-fields').innerHTML = `<form id="writeback-map"><p>${importId ? '按导入批次冻结的源记录回填解析结果。' : `仅回传当前明确选中的 ${selected.size} 个作品；按 ID 匹配，重复 ID 的多行都会列入预览。`}</p>${importId ? '' : `<label>目标作品 ID 列（文本）<select name="workIdField" required>${mappingOptions(fields.filter(f => Number(f.type) === 1))}</select></label>`}<div class="filter-form">${keys.map(key => `<label>${metricNames[key]}<select name="${key}">${mappingOptions(fields.filter(f => writebackFieldAllowed(key,f) && f.id !== sourceShare))}</select></label>`).join('')}</div><p class="helper">如缺少目标列，请先在原表新增文本“作品ID”和超链接“网页链接”，再重新读取表结构。本插件不创建行或列；未匹配、未知指标跳过，原分享列不覆盖，人工修改会在执行前核对。</p><button class="primary">生成回传预览</button></form>`
    enhanceForms($('writeback-fields'))
    $('writeback-map').addEventListener('change', () => { ticket('writePlan'); writePlan = null; $('writeback-preview').replaceChildren() })
    submit('writeback-map', form => guardedWrite(async () => {
      const v = values(form), fields = Object.fromEntries(Object.entries(v).filter(([key]) => key !== 'workIdField'))
      if (!Object.keys(fields).length) throw Error('请至少映射一个回传字段。')
      if (importId && !fields.aweme_id) throw Error('请选择独立的作品 ID 文本列。');
      if (new Set(Object.values(fields)).size !== Object.values(fields).length) throw Error('不同数据字段不能映射到同一目标列。');
      const body = importId ? {importId,workIdField:fields.aweme_id,fields} : {url:result.target.url,tableId:result.target.tableId,workIdField:v.workIdField,fields,workIds:[...selected]}
      const revision = ticket('writePlan'), plan = await post('/writebacks/preview',body)
      if (current('writePlan',revision)) renderWriteback(plan)
    }))
  }
  async function guardedWrite(fn) { $('writeback-error').hidden = true; try { await fn() } catch (error) { $('writeback-error').hidden = false; $('writeback-error').textContent = error.message || '回传操作失败'; throw error } }
  bind('writeback-target','input', () => { ticket('writeSchema'); ticket('writePlan'); writeSchema = null; writePlan = null; $('writeback-fields').replaceChildren(); $('writeback-preview').replaceChildren() })
  submit('writeback-target', () => guardedWrite(() => readWriteSchema()))
  function renderWriteback(plan) {
    writePlan = plan
    const c = plan.counts || {}
    $('writeback-preview').innerHTML = `<h3>回传预览与结果 · ${statusLabel(plan.status)}</h3><p class="mono">${esc(plan.id)}</p><div class="scope-note">匹配作品 ${count(c.matchedWorks)} · 影响行数 ${count(c.matchedRows)} · 待写 ${count(c.ready)} · 已写 ${count(c.updated)} · 未匹配 ${count(c.unmatched)} · 跳过 ${count(c.skipped)} · 失败 ${count(c.failed)} · 待核对 ${count(c.uncertain)}<p>同一作品 ID 在目标表出现多行时，以上影响行数包含全部匹配行。请逐行核对差异。</p></div><div class="table-wrap"><table><thead><tr><th>作品 / 目标记录</th><th>原值</th><th>拟写入值</th><th>状态</th></tr></thead><tbody>${(plan.rows || []).map(row => `<tr><td>${esc(row.workId || '')}<small>${esc(row.recordId || '')}</small></td><td><pre>${esc(JSON.stringify(row.before || {},null,2))}</pre></td><td><pre>${esc(JSON.stringify(row.after || {},null,2))}</pre></td><td>${statusLabel(row.status)}<small>${esc(row.reason || '')}</small></td></tr>`).join('') || EmptyState('没有可回传记录。',{columns:4})}</tbody></table></div><div class="card-actions"><button id="execute-writeback" class="primary" ${plan.status !== 'preview' || !c.ready ? 'disabled':''}>确认写入 ${count(c.ready)} 行</button><button id="check-writeback">只读刷新结果</button></div><p class="helper">执行失败或结果不确定时，先只读刷新结果，再按实际情况重新预览；不自动重试写入。</p>`
    bind('execute-writeback','click',event => withBusy(event.currentTarget, () => guardedWrite(async () => {
      modal.setBusy(true)
      try { renderWriteback(await post(`/writebacks/${encodeURIComponent(plan.id)}/execute`)) } finally { modal.setBusy(false) }
    })))
    bind('check-writeback','click',event => withBusy(event.currentTarget, () => guardedWrite(async () => renderWriteback(await request(`/writebacks/${encodeURIComponent(plan.id)}`)))))
  }
  function openWriteback(batch = null) {
    importId = batch?.id || null; writePlan = null; writeSchema = null; ticket('writeSchema'); ticket('writePlan')
    $('writeback-title').textContent = batch ? '回填解析结果' : '回传所选作品'
    $('writeback-fields').replaceChildren(); $('writeback-preview').replaceChildren(); $('writeback-tables').replaceChildren(); $('writeback-error').hidden = true
    $('writeback-target').elements.url.value = batch?.source?.url || ''
    $('writeback-target').hidden = Boolean(batch)
    modal.show()
    if (batch) withBusy(null, () => guardedWrite(() => readWriteSchema(batch.source?.tableId)))
  }
  if ($('open-writeback')) bind('open-writeback','click', () => { if (selected.size) openWriteback() })
  bind('writeback-close','click',() => modal.close())
  bind('writeback-dialog','close', () => { ticket('writeSchema'); ticket('writePlan') })
  if ($('clear-selected')) bind('clear-selected','click',() => { selected.clear(); document.querySelectorAll('[data-select-work]').forEach(node => { node.checked = false }); selection() })
  document.addEventListener('change',event => {
    const node = event.target.closest('[data-select-work]')
    if (!node) return
    if (node.checked) { if (selected.size >= 1000) { node.checked = false; reportError(Error('一次最多选择 1000 个作品。')); return } selected.add(node.dataset.selectWork) } else selected.delete(node.dataset.selectWork)
    selection()
  })
  document.addEventListener('click',event => {
    // 评论删除：确认后删本地记录并刷新当前页（只影响本机采集库，抖音平台不受影响）
    const commentButton = event.target.closest('[data-del-comment]')
    if (commentButton) {
      if (!askConfirmComment) return
      const cid = commentButton.dataset.delComment
      return withBusy(commentButton, () => askConfirmComment(cid, commentButton.dataset.commentNick, commentButton.dataset.commentBody))
    }
    const button = event.target.closest('[data-import]')
    if (!button) return
    withBusy(button,async () => {
      if (button.dataset.import) { const revision = ticket('import'), result = await request(`/imports/${encodeURIComponent(button.dataset.import)}`); if (current('import',revision)) renderImport(result) }
    })
  })
  selection()
  return { selected, async load(view) {
    activeView = view
    if (view === 'comments') { bindCommentOptionInputs(); void fillCommentOptions() }
    if (view !== 'imports') return list(view)
    const revision = ticket('status')
    const result = await request('/integrations/bitable/status')
    if (current('status',revision)) $('integration-status').textContent = result.enabled && result.configured ? '多维表格连接已配置。读取与回传使用服务端应用身份。' : `多维表格暂不可用：${result.reason || '请在管道服务配置应用授权'}。Excel 导入仍可使用。`
    await history()
  },
  // 删除评论后刷新评论列表（供 app.js 调用；闭包内直接用 list，不靠参数传递）
  async reloadComments() { return list('comments') },
  dispose() { disposed = true; modal.dispose() } }
}
