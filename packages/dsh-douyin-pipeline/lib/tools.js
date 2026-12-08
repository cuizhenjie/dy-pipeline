import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { api, requestPipelineRaw, ensureCsvBom, pluginConfig, runJobAndWait, fmtJob, truncate } from './pipeline.js'
import { buildReportHtml } from './report-export.js'

const string = (description, extra = {}) => ({ type: 'string', description, ...extra })
const source = string('all 全部；internal 内部素人矩阵；external 外部关键词发现；同一作品可以同时属于两类。', { enum: ['all', 'internal', 'external'] })
const date = string('首次采集时间的 ISO 日期或日期时间；不是作品发布时间。')
const output = {
  schema: { type: 'object', required: ['ok', 'output'], additionalProperties: false, properties: { ok: { type: 'boolean' }, output: { type: 'string' } } },
  render: (_args, value) => [{ type: 'text', text: (value.ok ? '' : '❌ ') + value.output }],
}

function define(name, description, properties, required, run) {
  const parameters = { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) }
  return { name, description, parameters, output, timeoutMs: 180_000,
    async execute(args = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是对象')
      for (const key of required) if (args[key] === undefined || args[key] === null || args[key] === '') throw new Error(`缺少 ${key}`)
      for (const [key, value] of Object.entries(args)) {
        const field = properties[key]
        if (!field) throw new Error(`未知参数 ${key}`)
        if (value === undefined) continue
        if (typeof value !== field.type) throw new Error(`${key} 应该是${field.type === 'string' ? '字符串' : field.type === 'number' ? '数字' : '布尔值'}`)
        if (typeof value === 'string' && value.length > 30_000) throw new Error(`${key} 过长`)
        if (field.enum && !field.enum.includes(value)) throw new Error(`${key} 只能是 ${field.enum.join(' / ')}`)
      }
      const result = await run(args)
      return typeof result === 'string' ? { ok: true, output: result } : result
    },
  }
}

function identifier(value, kind = 'ID') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error(`${kind} 格式无效`)
  return value
}
function assetUuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new Error('素材 ID 格式无效')
  return value
}
function numericId(value) {
  if (!/^\d{1,30}$/.test(value)) throw new Error('ID 必须是数字字符串')
  return value
}
function query(args, keys) {
  const result = new URLSearchParams()
  for (const key of keys) if (args[key] !== undefined && args[key] !== '') result.set(key, args[key])
  return result.toString()
}
async function exportFile(prefix, suffix, content) {
  const dir = pluginConfig().exportDir
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.${suffix}`)
  await writeFile(file, content, { encoding: 'utf8', flag: 'wx' })
  return `已导出：${file}`
}
function workText(work) {
  const sources = work.sources || [work.source]
  return `#${work.aweme_id} ${sources.includes('internal') ? '内部矩阵 ' : ''}${sources.includes('external') ? '外部发现 ' : ''}@${work.douyin_id || work.author_nickname || '未知账号'} | 赞 ${work.digg_count ?? '未知'} / 评 ${work.comment_count ?? '未知'} / 分享 ${work.share_count ?? '未知'} / 藏 ${work.collect_count ?? '未知'} | ${String(work.caption || '').replace(/\s+/g, ' ').slice(0, 120)}`
}

function objectJson(value, allowed, label = 'JSON') {
  let parsed
  try { parsed = JSON.parse(value || '{}') } catch { throw Error(`${label} 格式无效`) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error(`${label} 必须是对象`)
  for (const [key, field] of Object.entries(parsed)) {
    if (!allowed.includes(key) || typeof field !== 'string' || !field || field.length > 128) throw Error(`${label} 字段无效：${key}`)
  }
  return parsed
}
const mappingKeys = ['workId','workUrl']
const writeKeys = ['aweme_id','url','digg_count','comment_count','share_count','collect_count','last_collected_at','collection_status','incomplete_flags']

export const TOOLS = [
  define('douyin_job_control', '真实动作：对明确任务ID执行暂停pause、恢复resume、终止terminate或删除记录delete。暂停/终止可能先返回过渡状态；恢复沿用原任务ID。终止不可恢复；删除仅允许success/partial/failed/terminated，保留已采作品评论报告。按用户已授权具体任务和动作执行，工具不宣称显示界面确认。全局平台暂停时不自动解除或重试。', {id:string('完整任务 ID'),action:string('任务操作',{enum:['pause','resume','terminate','delete']})}, ['id','action'], async a => {
    const id=identifier(a.id,'任务 ID')
    const result=await api(a.action==='delete'?'DELETE':'POST',`/jobs/${id}${a.action==='delete'?'':'/'+a.action}`,{})
    if(a.action==='delete' ? result.deleted!==true || result.jobId!==id : result.job?.job_id!==id) throw Error('任务操作响应无法确认，请查询任务状态核对')
    return JSON.stringify(result)
  }),
  define('douyin_comment_delete', '真实动作：删除**本机采集库里**的评论记录（只影响本地数据；抖音平台上的评论不受影响，下次采集会重新采回）。可按单条评论 ID 删除，或按作品 ID 清空该作品全部本地评论。删除前先用 douyin_comments / douyin_works 查询确认目标；被删评论的子回复会一并删除。不可恢复。', {
    cid: string('单条评论 ID（cid）'), workId: string('作品 ID；给这个就是清空该作品全部本地评论'), confirm: { type: 'boolean', description: '确认删除（必须为 true，避免误删）' }
  }, ['confirm'], async a => {
    if (a.confirm !== true) throw Error('删除不可恢复，需要 confirm=true 明确确认')
    if (!a.cid && !a.workId) throw Error('需要 cid（单条评论）或 workId（整篇作品）')
    if (a.cid && a.workId) throw Error('cid 与 workId 只能给一个')
    const result = a.cid
      ? await api('DELETE', `/comments/${encodeURIComponent(a.cid)}`)
      : await api('DELETE', `/works/${encodeURIComponent(a.workId)}/comments`)
    if (!result || result.ok !== true) throw Error('删除未能确认，请查询评论列表核对')
    return JSON.stringify(result)
  }),
  define('douyin_bitable_schema', '只读检查指定多维表格的可选数据表和字段 ID，不创建表列，不回传凭据。', { url:string('多维表格 URL'), tableId:string('数据表 ID') }, ['url'], async a => truncate(JSON.stringify(await api('POST','/bitable/schema',a)))),
  define('douyin_import_batch', '导入批次：preview 只读多维表格并解析分享链接；remap 用字段 ID 重新映射；get 读取批次；commit 将有效唯一作品提交真实采集。Excel 文件请使用工作台的数据导入页。提交前应核对预览与用户已授权范围。', {
    action:string('操作',{enum:['preview','remap','get','commit']}), url:string('preview 多维表格 URL'), tableId:string('数据表 ID'), id:string('已有批次 ID'), mapping:string('JSON 对象，仅 workId/workUrl，值为列 key 或 field_id')
  }, ['action'], async a => {
    const mapping = a.mapping ? objectJson(a.mapping,mappingKeys,'字段映射') : undefined
    if (a.action === 'preview') { if (!a.url || a.id) throw Error('preview 需要 url，不能带 id'); return truncate(JSON.stringify(await api('POST','/imports/bitable/preview',{url:a.url,...(a.tableId ? {tableId:a.tableId}:{}),...(mapping ? {mapping}:{})}))) }
    if (a.url || a.tableId || (a.action !== 'remap' && a.mapping)) throw Error('此操作包含不适用参数')
    const id = identifier(a.id,'批次 ID')
    if (a.action === 'remap' && (!mapping || !Object.keys(mapping).length)) throw Error('remap 需要字段映射')
    return truncate(JSON.stringify(await api(a.action === 'get' ? 'GET':'POST',`/imports/${id}${a.action === 'get' ? '' : '/' + a.action}`,a.action === 'get' ? undefined : a.action === 'remap' ? {mapping}:{})))
  }),
  define('douyin_accounts', '查询本地作品发布者，不含评论者；互动量是所选本地作品最新累计量的汇总，不是账号全量指标。只读。', {q:string('昵称/账号'),source,limit:string('分页大小'),offset:string('偏移')}, [], async a => truncate(JSON.stringify(await api('GET',`/accounts?${query(a,['q','source','limit','offset'])}`)))),
  define('douyin_comment_list', '跨作品查询本地评论及实际回复对象，不代表平台全量，不推断意向。CSV 导出所有匹配结果。日期按评论首次采集时间。', {workId:string('作品 ID'),account:string('账号'),q:string('评论内容'),level:string('评论层级',{enum:['all','primary','reply']}),since:date,until:date,limit:string('页大小'),offset:string('偏移'),format:string('输出格式',{enum:['json','csv']})}, [], async a => {
    if (a.workId) numericId(a.workId)
    const path = `/comments?${query(a,['workId','account','q','level','since','until','limit','offset','format'])}`
    // CSV 导出走字节流：requestPipeline 的 response.text() 会剥掉 BOM，导出的文件在 Excel 里是乱码。
    if (a.format === 'csv') { const result = await requestPipelineRaw('GET',path); if(result.status !== 200) throw Error(`导出失败（${result.status}）`); return exportFile('douyin-comments','csv',ensureCsvBom(result.bytes)) }
    return truncate(JSON.stringify(await api('GET',path)))
  }),
  define('douyin_writeback', '多维表格回传：preview 冻结逐行改动；execute 才真实写入；get 仅查结果。普通模式明确指定作品 IDs、目标和字段；importId 模式从原导入批次回填解析 ID/标准链接，不允许更换目标。重复 ID 多行都会受影响，执行前核对预览与用户授权。失败/不确定不自动重放，不创建表列、不覆盖原分享列。', {
    action:string('操作',{enum:['preview','execute','get']}),id:string('回传计划 ID'),importId:string('分享链接来源批次 ID'),url:string('普通模式目标 URL'),tableId:string('目标表 ID'),workIdField:string('目标作品 ID 文本列 field_id'),workIds:string('普通模式显式作品 ID，逗号分隔，最多1000个'),fields:string('JSON 对象，数据字段名映射到 field_id')
  }, ['action'], async a => {
    if (a.action !== 'preview') { if(Object.keys(a).some(k => !['action','id'].includes(k))) throw Error('get/execute 仅接收 id'); const id=identifier(a.id); return truncate(JSON.stringify(await api(a.action === 'get' ? 'GET':'POST',`/writebacks/${id}${a.action === 'execute' ? '/execute':''}`,a.action === 'execute' ? {}:undefined))) }
    if (a.id || !a.workIdField || !a.fields) throw Error('preview 需要 workIdField 和 fields，不能带计划 id')
    const fields=objectJson(a.fields,writeKeys,'回传字段')
    if (!Object.keys(fields).length || new Set(Object.values(fields)).size !== Object.values(fields).length) throw Error('回传映射不能为空或使用重复目标列')
    let body
    if (a.importId) { if(a.url || a.tableId || a.workIds || fields.aweme_id !== a.workIdField) throw Error('导入回填目标固定，aweme_id 必须映射到 workIdField'); body={importId:identifier(a.importId),workIdField:a.workIdField,fields} }
    else { if(!a.url || !a.workIds) throw Error('普通回传需要 url 和显式 workIds'); const workIds=[...new Set(a.workIds.split(',').map(v=>numericId(v.trim())))]; if(workIds.length>1000) throw Error('一次最多1000个作品'); body={url:a.url,...(a.tableId?{tableId:a.tableId}:{}),workIdField:a.workIdField,fields,workIds} }
    return truncate(JSON.stringify(await api('POST','/writebacks/preview',body)))
  }),
  define('douyin_status', '查询本机采集管道状态、采集器可达性与最近任务。只读；健康状态不是登录有效或采集验收通过。', {}, [], async () => {
    const health = await api('GET', '/health')
    const { jobs } = await api('GET', '/jobs?limit=5')
    return `管道状态：${JSON.stringify(health)}\n${(jobs || []).map(fmtJob).join('\n') || '尚无任务'}`
  }),
  define('douyin_keywords', '列出关键词 ID、词条、启停状态及来源。只读。', {}, [], async () => {
    const { keywords } = await api('GET', '/keywords')
    return (keywords || []).map(k => `#${k.id} ${k.enabled ? '启用' : '停用'} ${k.word} (${k.origin})`).join('\n') || '尚无关键词'
  }),
  define('douyin_keyword_add', '添加本地关键词，不触发采集。飞书管理的词条应在对应权威来源维护。', { word: string('关键词'), enabled: { type: 'boolean', description: '是否启用，默认 true' } }, ['word'], async a => JSON.stringify(await api('POST', '/keywords', a))),
  define('douyin_keyword_update', '按 ID 修改关键词或启停状态，不触发采集。', { id: string('关键词 ID'), word: string('新关键词'), enabled: { type: 'boolean', description: '是否启用' } }, ['id'], async a => {
    if (a.word === undefined && a.enabled === undefined) throw new Error('至少提供 word 或 enabled')
    return JSON.stringify(await api('PATCH', `/keywords/${numericId(a.id)}`, { ...(a.word !== undefined ? { word: a.word } : {}), ...(a.enabled !== undefined ? { enabled: a.enabled } : {}) }))
  }),
  define('douyin_keyword_remove', '按 ID 删除关键词配置，不删除已采数据。', { id: string('关键词 ID') }, ['id'], async a => JSON.stringify(await api('DELETE', `/keywords/${numericId(a.id)}`))),
  define('douyin_search', '真实动作：会真的请求抖音接口，采集关键词相关作品及评论。遵循用户已经授权的关键词与范围；未授权时执行前跟用户确认。遇到风控或登录要求停止，不绕过验证。不填 keyword 时搜索所有启用词；返回任务状态不代表完整采集。', { keyword: string('指定关键词；省略代表全部启用词') }, [], a => runJobAndWait('已提交搜索任务：', '/jobs/keyword-search', a)),
  define('douyin_import_links', '真实动作：请求抖音作品详情及评论，导入内部素人矩阵。支持 v.douyin.com 短链、完整链接和分享口令；按用户授权范围执行。', { links: string('多条链接或分享口令，用换行分隔') }, ['links'], a => {
    const links = a.links.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)
    if (!links.length) throw new Error('链接不能为空')
    return runJobAndWait('已提交内部矩阵导入：', '/jobs/link-import', { links })
  }),
  define('douyin_refresh', '真实动作：刷新已入库作品互动量及可访问评论。internal 为内部素人矩阵，external 为外部发现，all 为全部。遵循已授权范围；风控时停止。', { scope: source, ids: string('可选作品 ID，逗号分隔') }, ['scope'], a => runJobAndWait('已提交刷新：', '/jobs/refresh', { scope: a.scope, ...(a.ids ? { ids: a.ids.split(',').map(s => numericId(s.trim())) } : {}) })),
  define('douyin_resume', '人工完成登录或验证后解除本地采集暂停。不解决平台验证，不自动提交新任务；解除后再按用户授权提交采集。', {}, [], async () => JSON.stringify(await api('POST', '/jobs/resume', {}))),
  define('douyin_job', '查询完整任务 ID 的状态、失败原因、不完整标记和作品明细；省略 ID 列最近任务。只读。', { id: string('任务完整 ID') }, [], async a => a.id ? JSON.stringify(await api('GET', `/jobs/${identifier(a.id)}`)) : (await api('GET', '/jobs?limit=20')).jobs.map(fmtJob).join('\n') || '尚无任务'),
  define('douyin_works', '查询或导出已入库作品。source=internal 内部素人矩阵，external 外部关键词发现。账号支持抖音号/昵称/账号 ID；时间按首次采集时间；sort 支持按点赞/互动热度排序。CSV 导出全部匹配筛选结果，忽略展示分页；total 为匹配总数。只读；导出写本地文件，不触发抖音采集。', {
    source, keyword: string('命中关键词'), account: string('抖音号、昵称或账号 ID'), url: string('作品链接或 ID'), since: date, until: date,
    sort: string('排序方式：id 默认；digg_desc 点赞从高到低；engagement_desc 综合互动热度；published_desc 最新发布', { enum: ['id', 'digg_desc', 'engagement_desc', 'published_desc'] }),
    limit: string('页大小，建议 50'), offset: string('分页偏移，默认 0'), format: string('json 或 csv', { enum: ['json', 'csv'] }),
  }, [], async a => {
    const qs = query(a, ['source', 'keyword', 'account', 'url', 'since', 'until', 'sort', 'limit', 'offset', 'format'])
    if (a.format === 'csv') {
      const result = await requestPipelineRaw('GET', `/works?${qs}`)
      if (result.status !== 200) throw new Error(`导出失败（${result.status}）`)
      return exportFile('douyin-works', 'csv', ensureCsvBom(result.bytes))
    }
    const result = await api('GET', `/works?${qs}`)
    return `匹配 ${result.total ?? result.works.length} 条，本页 ${result.works.length} 条：\n${truncate(result.works.map(workText).join('\n'))}`
  }),
  define('douyin_comments', '查看已采集一级评论及二级回复。返回评论 ID、父评论 ID、时间和原文；不做意向、情绪或真实性判断。format=csv 导出当前作品本地评论。', { id: string('作品 ID'), format: string('json 或 csv', { enum: ['json', 'csv'] }) }, ['id'], async a => {
    const id = numericId(a.id)
    if (a.format === 'csv') {
      const result = await requestPipelineRaw('GET', `/works/${id}/comments.csv`)
      if (result.status !== 200) throw new Error(`导出失败（${result.status}）`)
      return exportFile('douyin-comments', 'csv', ensureCsvBom(result.bytes))
    }
    return truncate(JSON.stringify(await api('GET', `/works/${id}/comments`), null, 2))
  }),
  define('douyin_bitable_sync', '真实动作：与已配置的飞书多维表格同步。pull-keywords 拉取关键词，push-works 推送作品；仅在用户授权方向及范围内执行，不把评论意向等 AI 判断写入原始数据。', { direction: string('同步方向', { enum: ['pull-keywords', 'push-works'] }) }, ['direction'], async a => JSON.stringify(await api('POST', `/bitable/${a.direction}`, {}))),
  define('douyin_report_create', '从已入库数据创建不可变内容复盘快照，不请求抖音、不做 AI 评论判断。区间按作品首次采集时间；互动量为这些作品的最新累计数，不能称区间新增或完整年报。', { title: string('报告标题'), source, since: date, until: date }, [], async a => {
    const report = await api('POST', '/reports', a)
    return `快照已创建：${report.id}\n${report.title}\n${report.scopeNote}\n${JSON.stringify(report.metrics)}`
  }),
  define('douyin_reports', '列出已保存内容复盘快照。只读。', {}, [], async () => truncate(JSON.stringify(await api('GET', '/reports'), null, 2))),
  define('douyin_report', '按快照 ID 查看固定报告及数据完整性；format=html 导出可离线打开的交互单 HTML。没有历史快照不得编造增长、观看偏好或年度数据。', { id: string('报告快照 ID'), format: string('json 或 html', { enum: ['json', 'html'] }) }, ['id'], async a => {
    const snapshot = await api('GET', `/reports/${identifier(a.id)}`)
    if (a.format === 'html') return exportFile('douyin-review', 'html', await buildReportHtml(snapshot))
    return truncate(JSON.stringify(snapshot, null, 2))
  }),
  define('douyin_soyoung_catalog', '查询新氧医美百科(soyoung.com/itemk)项目与产品词库、核心痛点及推荐抖音搜索裂变词。只读。', {
    kind: string('类型筛选：all 全部 / project 医美项目 / product 医美产品', { enum: ['all', 'project', 'product'] }),
    category: string('类目筛选，如 光电抗衰、注射再生、玻尿酸填充、眼鼻轮廓 等'),
    q: string('按名称、品牌或痛点关键词检索'),
    limit: string('返回上限，默认 50'),
  }, [], async a => truncate(JSON.stringify(await api('GET', `/soyoung/items?${query(a, ['kind', 'category', 'q', 'limit'])}`), null, 2))),
  define('douyin_soyoung_parse', '真实动作：抓取解析 https://www.soyoung.com/itemk 公开词条页面（遇到登录/验证页即合规停止不绕过），或解析用户粘贴的新氧项目文本并入库。', {
    url: string('https://www.soyoung.com/itemk 及其子页面 URL'),
    text: string('从新氧页面复制的项目/产品介绍文本（防反爬兜底或自定义词条）'),
    kind: string('project 或 product', { enum: ['project', 'product'] }),
    category: string('所属医美类目，如 光电抗衰'),
  }, [], async a => {
    if (!a.url && !a.text) throw new Error('url 与 text 至少提供一个')
    return truncate(JSON.stringify(await api('POST', '/soyoung/parse', a), null, 2))
  }),
  define('douyin_soyoung_seed', '真实动作：将选定的新氧医美词条裂变为抖音搜索关键词入库；autoSearch=true 时直接提交真实抖音搜索任务。', {
    slugs: string('新氧词条 slug 列表，逗号分隔'),
    customWords: string('额外自定义搜索词，逗号分隔'),
    autoSearch: { type: 'boolean', description: '是否在入库关键词后立即提交抖音关键词搜索（默认 false）' },
  }, [], async a => {
    const slugs = a.slugs ? a.slugs.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean) : []
    const customWords = a.customWords ? a.customWords.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean) : []
    if (!slugs.length && !customWords.length) throw new Error('slugs 与 customWords 至少提供一个')
    return truncate(JSON.stringify(await api('POST', '/soyoung/seed-keywords', { slugs, customWords, autoSearch: a.autoSearch === true }), null, 2))
  }),
  define('douyin_redfox_search', '真实动作：通过已配置的 RedFox 免登录计费通道抓取抖音热门作品或日/周榜单并入库（不含评论，须用户确认后设 confirm=true）。', {
    keyword: string('搜索词（mode=search 或 search_wide 时必填）'),
    mode: string('抓取模式', { enum: ['search', 'search_wide', 'daily_hot', 'weekly_rise'] }),
    sortType: string('排序：4 最热（默认）/ 0 综合 / 2 最新', { enum: ['0', '2', '4'] }),
    confirm: { type: 'boolean', description: '确认执行计费接口调用（必须为 true）' },
  }, ['confirm'], async a => {
    if (a.confirm !== true) throw new Error('RedFox 为外部计费通道，必须传 confirm=true 确认范围')
    const mode = a.mode || 'search'
    if (mode.startsWith('search') && !a.keyword) throw new Error('搜索模式需要提供 keyword')
    return truncate(JSON.stringify(await api('POST', '/redfox/search', {
      keyword: a.keyword || '',
      mode,
      sortType: a.sortType ? Number(a.sortType) : 4,
      confirmMetered: true,
    }), null, 2))
  }),
  define('douyin_media_download', '真实动作：管理抖音作品无水印视频/图文素材采集下载（支持 DDR 主通道与 RedFox 兜底）。start 提交异步下载，status 查询单条，list 列出记录，delete 删除本地文件。', {
    action: string('操作类型', { enum: ['start', 'status', 'list', 'delete'] }),
    workId: string('作品 ID（start 时与 url 二选一，list 时可选过滤）'),
    url: string('抖音作品链接（start 时与 workId 二选一）'),
    channel: string('下载通道：auto 自动（优先DDR）/ ddr / redfox', { enum: ['auto', 'ddr', 'redfox'] }),
    id: string('下载任务 UUID（status / delete 时必填）'),
  }, ['action'], async a => {
    if (a.action === 'list') {
      return truncate(JSON.stringify(await api('GET', `/downloads?${query(a, ['workId'])}`), null, 2))
    }
    if (a.action === 'status' || a.action === 'delete') {
      const id = identifier(a.id, '下载 ID')
      return truncate(JSON.stringify(await api(a.action === 'delete' ? 'DELETE' : 'GET', `/downloads/${id}`), null, 2))
    }
    if (!a.workId && !a.url) throw new Error('start 需要提供 workId 或 url')
    if (a.workId) numericId(a.workId)
    return truncate(JSON.stringify(await api('POST', '/downloads', {
      ...(a.workId ? { workId: a.workId } : {}),
      ...(a.url ? { url: a.url } : {}),
      ...(a.channel ? { channel: a.channel } : {}),
    }), null, 2))
  }),
  define('douyin_med_studio', '医美自媒体 AI 工坊：hook_lab / topic_radar / clone_plan 只保存草稿。topic_radar 按本地作品库互动排序选题，库不足返回中文空态，不轮换固定标题。compliance_check 做违禁词自检。credentials_get / credentials_save 读写运营人员自行填写的机构许可、医师资格、医疗广告审查证明（不核验真伪）。export_copy 在三项都已填写时导出可发布分镜文案，缺任何一项都会拒绝。asset_* 管理本账号素材库（只收 own_finished / authorized_grant，不收他人下载）。另有 list/get/delete 蓝图历史。', {
    action: string('操作类型', { enum: ['hook_lab', 'topic_radar', 'clone_plan', 'compliance_check', 'credentials_get', 'credentials_save', 'export_copy', 'list', 'get', 'delete', 'asset_list', 'asset_get', 'asset_create', 'asset_update', 'asset_delete'] }),
    workId: string('对标作品 ID'),
    customCaption: string('自定义作品文案（hook_lab 可选替代）'),
    soyoungSlug: string('关联的医美项目 slug'),
    category: string('topic_radar 类目筛选：只排序本地作品里能对上该类目的项目，对不上则返回空态'),
    keyword: string('topic_radar 关键词筛选：只排序本地作品库里命中该词的作品'),
    persona: string('clone_plan 人设', { enum: ['doctor_ip', 'consultant_ip', 'diary_ip'] }),
    text: string('compliance_check 待检测口播/标题文案'),
    institutionLicense: string('机构许可编号，运营人员自行填写，系统不核验'),
    physicianQualification: string('医师资格编号，运营人员自行填写，系统不核验'),
    adReviewCertificate: string('医疗广告审查证明文号，运营人员自行填写，系统不核验'),
    kind: string('list 筛选类型', { enum: ['all', 'hook_lab', 'topic_radar', 'clone_plan'] }),
    id: string('蓝图或素材 UUID（get / delete / export_copy / asset_get / asset_update / asset_delete 必填）'),
    title: string('素材标题'),
    source: string('素材来源：own_finished 本账号成片 / authorized_grant 已获授权', { enum: ['own_finished', 'authorized_grant'] }),
    authorizationStatus: string('授权状态', { enum: ['pending', 'authorized', 'revoked'] }),
    filePath: string('用户自有的本机文件路径'),
    fileName: string('文件名'),
    notes: string('备注'),
    tags: string('标签，逗号分隔'),
    assetIds: string('clone_plan 要挂到镜号上的素材 UUID，逗号分隔，最多 5 个'),
  }, ['action'], async a => {
    if (a.workId) numericId(a.workId)
    if (a.action === 'list') {
      return truncate(JSON.stringify(await api('GET', `/studio/blueprints?${query(a, ['kind', 'workId'])}`), null, 2))
    }
    if (a.action === 'get' || a.action === 'delete') {
      const id = identifier(a.id, '蓝图 ID')
      return truncate(JSON.stringify(await api(a.action === 'delete' ? 'DELETE' : 'GET', `/studio/blueprints/${id}`), null, 2))
    }
    if (a.action === 'compliance_check') {
      if (!a.text) throw new Error('compliance_check 需要提供 text')
      return truncate(JSON.stringify(await api('POST', '/studio/compliance-check', { text: a.text }), null, 2))
    }
    if (a.action === 'credentials_get') {
      return truncate(JSON.stringify(await api('GET', '/studio/credentials'), null, 2))
    }
    if (a.action === 'credentials_save') {
      const body = {}
      for (const key of ['institutionLicense', 'physicianQualification', 'adReviewCertificate']) {
        if (a[key] !== undefined) body[key] = a[key]
      }
      return truncate(JSON.stringify(await api('POST', '/studio/credentials', body), null, 2))
    }
    if (a.action === 'export_copy') {
      const id = identifier(a.id, '蓝图 ID')
      return truncate(JSON.stringify(await api('POST', `/studio/blueprints/${id}/export`, {}), null, 2))
    }
    if (a.action === 'hook_lab') {
      return truncate(JSON.stringify(await api('POST', '/studio/hook-lab', {
        ...(a.workId ? { workId: a.workId } : {}),
        ...(a.customCaption ? { customCaption: a.customCaption } : {}),
        ...(a.soyoungSlug ? { soyoungSlug: a.soyoungSlug } : {}),
      }), null, 2))
    }
    if (a.action === 'topic_radar') {
      return truncate(JSON.stringify(await api('POST', '/studio/topic-radar', {
        ...(a.category ? { category: a.category } : {}),
        ...(a.keyword ? { keyword: a.keyword } : {}),
        ...(a.soyoungSlug ? { soyoungSlugs: [a.soyoungSlug] } : {}),
      }), null, 2))
    }
    if (a.action === 'asset_list') {
      return truncate(JSON.stringify(await api('GET', `/assets?${query(a, ['soyoungSlug', 'authorizationStatus', 'source'])}`), null, 2))
    }
    if (a.action === 'asset_get' || a.action === 'asset_delete') {
      const id = assetUuid(a.id)
      return truncate(JSON.stringify(await api(a.action === 'asset_delete' ? 'DELETE' : 'GET', `/assets/${id}`), null, 2))
    }
    if (a.action === 'asset_create' || a.action === 'asset_update') {
      if (a.action === 'asset_create' && !a.title) throw new Error('asset_create 需要 title')
      if (a.action === 'asset_create' && !a.source) throw new Error('asset_create 需要 source（own_finished 或 authorized_grant）')
      const body = {}
      if (a.title) body.title = a.title
      if (a.source) body.source = a.source
      if (a.authorizationStatus) body.authorizationStatus = a.authorizationStatus
      if (a.soyoungSlug) body.soyoungSlug = a.soyoungSlug
      if (a.filePath) body.filePath = a.filePath
      if (a.fileName) body.fileName = a.fileName
      if (a.notes) body.notes = a.notes
      if (a.tags) body.tags = a.tags.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean)
      if (a.action === 'asset_create') {
        return truncate(JSON.stringify(await api('POST', '/assets', body), null, 2))
      }
      const id = assetUuid(a.id)
      return truncate(JSON.stringify(await api('PATCH', `/assets/${id}`, body), null, 2))
    }
    if (a.action !== 'clone_plan') throw new Error(`不支持的操作 ${a.action}`)
    let assetIds
    if (a.assetIds) {
      assetIds = a.assetIds.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean).map(item => assetUuid(item))
      if (assetIds.length > 5) throw new Error('assetIds 最多 5 个')
    }
    return truncate(JSON.stringify(await api('POST', '/studio/clone-plan', {
      ...(a.workId ? { workId: a.workId } : {}),
      ...(a.soyoungSlug ? { soyoungSlug: a.soyoungSlug } : {}),
      ...(a.persona ? { persona: a.persona } : {}),
      ...(assetIds ? { assetIds } : {}),
    }), null, 2))
  }),
]
