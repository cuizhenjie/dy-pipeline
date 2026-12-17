import { readFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { TOOLS } from './tools.js'
import { requestPipeline, requestPipelineRaw, setActiveLlmBridge } from './pipeline.js'
import { buildReportHtml } from './report-export.js'
import { createDshLlmBridge } from './dsh-llm-bridge.js'

export const name = 'douyin'
export const inject = ['tools', 'webServer', 'skills']
const BASE = '/douyin-pipeline'
const WRITE_METHODS = new Set(['POST', 'PATCH', 'DELETE'])
// 静态资源显式白名单：新增脚本、样式或字体都必须登记在这里，否则一律 404。
const assets = new Map([
  ['/creator.js', ['creator.js', 'text/javascript']], ['/creator.css', ['creator.css', 'text/css']],
  ['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/exchange.js', ['exchange.js', 'text/javascript']],
  ['/med-studio.js', ['med-studio.js', 'text/javascript']], ['/components.js', ['components.js', 'text/javascript']],
  ['/report-view.js', ['report-view.js', 'text/javascript']], ['/router.js', ['router.js', 'text/javascript']],
  ['/studio-workflow.js', ['studio-workflow.js', 'text/javascript']],
  ['/douyin-session.js', ['douyin-session.js', 'text/javascript']],
  ['/explore-host.js', ['explore-host.js', 'text/javascript']],
  ['/explore/index.html', ['explore/index.html', 'text/html']],
  ['/explore/explore.js', ['explore/explore.js', 'text/javascript']],
  ['/explore/explore.css', ['explore/explore.css', 'text/css']],
  ['/explore/workbench.css', ['explore/workbench.css', 'text/css']],
  ['/living-report-host.js', ['living-report-host.js', 'text/javascript']],
  ['/living-report/index.html', ['living-report/index.html', 'text/html']],
  ['/living-report/living-report.js', ['living-report/living-report.js', 'text/javascript']],
  ['/living-report/living-report.css', ['living-report/living-report.css', 'text/css']],
  ['/settings.js', ['settings.js', 'text/javascript']],
  ['/material-library.js', ['material-library.js', 'text/javascript']],
  ['/video-breakdown.js', ['video-breakdown.js', 'text/javascript']],
  ['/work-analysis.js', ['work-analysis.js', 'text/javascript']],
  ['/breakdown-storyboard.js', ['breakdown-storyboard.js', 'text/javascript']],
  ['/clone-plan.js', ['clone-plan.js', 'text/javascript']],
  ['/work-analysis.css', ['work-analysis.css', 'text/css']],
  ['/creative.css', ['creative.css', 'text/css']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/report.css', ['report.css', 'text/css']],
  // 界面字体随包自托管（SIL OFL 1.1，许可见 licenses/），不依赖任何外部字体服务
  ['/fonts/dm-sans-latin.woff2', ['fonts/dm-sans-latin.woff2', 'font/woff2']],
  ['/fonts/martian-mono-latin.woff2', ['fonts/martian-mono-latin.woff2', 'font/woff2']],
  ['/fonts/lustria-latin.woff2', ['fonts/lustria-latin.woff2', 'font/woff2']],
])
// 管道路径只接受白名单字符；查询串不转发原始请求行，而是按逐项校验过的参数重新编码后拼出
const SAFE_PATH = /^[A-Za-z0-9/_.-]{1,512}$/
function upstreamTarget(path, params) {
  if (!SAFE_PATH.test(path)) throw fail('无效的管道路径', 400)
  const search = new URLSearchParams([...params]).toString()
  return search ? `${path}?${search}` : path
}
const routes = [
  [/^\/creator$/, ['GET'], []],
  [/^\/creator\/trends$/, ['GET'], ['refresh']],
  [/^\/creator\/providers$/, ['GET'], []],
  [/^\/creator\/templates$/, ['GET', 'POST'], []],
  [/^\/creator\/templates\/[a-f0-9-]{36}$/, ['GET', 'DELETE'], []],
  [/^\/creator\/templates\/[a-f0-9-]{36}\/use$/, ['POST'], []],
  [/^\/creator\/jobs$/, ['GET'], ['projectId']],
  [/^\/creator\/jobs\/[a-f0-9-]{36}$/, ['GET'], []],
  [/^\/creator\/jobs\/[a-f0-9-]{36}\/cancel$/, ['POST'], []],
  [/^\/creator\/archives\/import$/, ['POST'], []],
  [/^\/creator\/(brand|projects|import)$/, ['POST'], []],
  [/^\/creator\/media\/[a-f0-9-]{36}$/, ['PATCH'], []],
  [/^\/creator\/projects\/[a-f0-9-]{36}$/, ['GET','PATCH','DELETE'], ['revision']],
  [/^\/creator\/projects\/[a-f0-9-]{36}\/(adapt|rewrite|render|generate)$/, ['POST'], []],
  [/^\/creator\/projects\/[a-f0-9-]{36}\/(subtitles|archive)$/, ['GET'], ['assets']],
  [/^\/explore\/request$/, ['POST'], []],
  [/^\/explore\/hot-topics$/, ['GET'], ['category', 'refresh', 'limit']],
  [/^\/living-report\/snapshot$/, ['GET'], []],
  [/^\/living-report\/sync$/, ['POST'], []],
  [/^\/materials$/, ['GET'], ['q','kind','status','limit','offset']],
  [/^\/breakdowns$/, ['GET','POST'], ['limit','offset','type','workId','downloadId']],
  [/^\/breakdowns\/[a-f0-9-]{36}$/, ['GET'], []],
  [/^\/breakdowns\/[a-f0-9-]{36}\/clone$/, ['POST'], []],
  [/^\/analysis$/, ['GET'], ['workId', 'breakdownId']],
  [/^\/analysis\/compare$/, ['POST'], []],
  [/^\/settings$/, ['GET', 'PATCH'], []],
  [/^\/integrations\/bitable\/status$/, ['GET'], []],
  [/^\/bitable\/schema$/, ['POST'], []],
  [/^\/imports$/, ['GET'], []],
  [/^\/imports\/(bitable|excel)\/preview$/, ['POST'], []],
  [/^\/imports\/[a-zA-Z0-9_-]{1,128}$/, ['GET'], []],
  [/^\/imports\/[a-zA-Z0-9_-]{1,128}\/(remap|commit)$/, ['POST'], []],
  [/^\/writebacks\/preview$/, ['POST'], []],
  [/^\/writebacks\/[a-zA-Z0-9_-]{1,128}$/, ['GET'], []],
  [/^\/writebacks\/[a-zA-Z0-9_-]{1,128}\/execute$/, ['POST'], []],
  [/^\/accounts$/, ['GET'], ['q','source','limit','offset']],
  [/^\/comments$/, ['GET'], ['workId','account','q','level','since','until','limit','offset','format']],
  // 删除单条本地评论（只删本地记录，不动抖音平台上的评论）
  [/^\/comments\/[A-Za-z0-9_-]{1,128}$/, ['DELETE'], []],
  // 按作品清空本地评论
  // 按作品读/清空本地评论 —— ⚠️ 必须与 GET 路由合并成一条：
  //   路由表按**顺序第一条匹配**，DELETE 单独一条会先命中 → 把 GET 请求打成 405（实测）。
  [/^\/works\/\d{1,30}\/comments(?:\.csv)?$/, ['GET', 'DELETE'], []],
  [/^\/health$/, ['GET'], []],
  [/^\/douyin\/session$/, ['GET'], []],
  [/^\/douyin\/session\/(sources|qrcode)$/, ['GET'], []],
  [/^\/douyin\/session\/verification$/, ['GET', 'POST'], []],
  [/^\/douyin\/session\/(login|logout|open|connect|confirm|cancel|login-window|activate)$/, ['POST'], []],
  [/^\/jobs\/[a-zA-Z0-9_-]{1,128}\/retry$/, ['POST'], []],
  [/^\/keywords$/, ['GET', 'POST'], []],
  [/^\/keywords\/\d{1,20}$/, ['PATCH', 'DELETE'], []],
  [/^\/jobs$/, ['GET'], ['limit']],
  [/^\/jobs\/(keyword-search|link-import|refresh|resume)$/, ['POST'], []],
  [/^\/jobs\/[a-zA-Z0-9_-]{1,128}\/(pause|resume|terminate)$/, ['POST'], []],
  [/^\/jobs\/[a-zA-Z0-9_-]{1,128}$/, ['GET', 'DELETE'], []],
  [/^\/works$/, ['GET'], ['source', 'account', 'url', 'since', 'until', 'limit', 'offset', 'keyword', 'caption', 'sort', 'format']],
  [/^\/works\/(\d{1,30})$/, ['GET', 'DELETE'], []],
  [/^\/bitable\/(pull-keywords|push-works)$/, ['POST'], []],
  [/^\/reports$/, ['GET', 'POST'], []],
  // 报告库历史删除：只删本机固定快照，不影响作品/评论等采集数据。
  [/^\/reports\/[a-zA-Z0-9_-]{1,128}$/, ['GET', 'DELETE'], []],
  [/^\/soyoung\/items$/, ['GET'], ['kind', 'category', 'q', 'limit', 'offset']],
  [/^\/soyoung\/(parse|seed-keywords)$/, ['POST'], []],
  [/^\/downloads$/, ['GET', 'POST'], ['workId', 'limit']],
  [/^\/downloads\/[a-zA-Z0-9_-]{1,128}$/, ['GET', 'DELETE'], []],
  [/^\/studio\/blueprints$/, ['GET'], ['kind', 'workId', 'limit', 'offset']],
  [/^\/studio\/blueprints\/[a-zA-Z0-9_-]{1,128}$/, ['GET', 'DELETE'], []],
  [/^\/assets$/, ['GET', 'POST'], ['soyoungSlug', 'authorizationStatus', 'source', 'limit']],
  [/^\/assets\/[a-zA-Z0-9_-]{1,128}$/, ['GET', 'PATCH', 'DELETE'], []],
  [/^\/studio\/blueprints\/[a-zA-Z0-9_-]{1,128}\/export$/, ['POST'], []],
  // 证照清单：运营人员本地填报的发布门禁凭据（落库前加密，见 douyin-pipeline-backend db.mjs）。
  [/^\/studio\/credentials$/, ['GET', 'POST'], []],
  [/^\/studio\/(hook-lab|topic-radar|clone-plan|benchmark-compare|compliance-check)$/, ['POST'], []],
]

function fail(message, status) { return Object.assign(new Error(message), { status }) }
function respond(res, status, text, contentType = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'content-type': contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', ...extra,
  })
  res.end(text)
}
function json(res, status, data) { respond(res, status, JSON.stringify(data)) }

export function validateCaller(req, write = false) {
  let origin
  try {
    const authority = new URL(`http://${req.headers.host || ''}`)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(authority.hostname) || authority.username || authority.password || authority.pathname !== '/') throw Error()
    origin = authority.origin
  } catch { throw fail('无效宿主地址', 403) }
  const caller = req.headers.origin
  const site = req.headers['sec-fetch-site']
  if ((caller && caller !== origin) || (site && !['same-origin', 'none'].includes(site))) throw fail('只允许同源请求', 403)
  // ⚠️ 桌面壳把页面请求经 Electron 自定义协议代理转进来，protocol.handle 收不到浏览器附加的 Origin
  //   （Electron 44 实测：同源 POST / PUT / DELETE 一律不带），宿主也刻意不代填。
  //   所以写操作只能以自定义请求头为准。Origin 出现时仍必须同源（上一行已拦）；不能反过来要求它必须出现，
  //   否则桌面壳里所有写操作都是 403。
  //   桌面壳内置模式（env 有 WORKBENCH_WRITE_TOKEN）：头里必须是主进程本次启动随机生成的写令牌——
  //   页面经 preload 桥读取、随写请求带上，宿主从 env 校验同一个值。
  //   ⚠️ 没有这个 env 时（旧包/独立部署）回落到静态标记，它只是意图标记不是凭证：直接访问 HTTP 端口
  //   时够用（跨站页面要带它必须先过预检，而本服务从不回应预检）；但桌面壳的自定义协议路径上
  //   Chromium 既不做预检也不传 Origin，会话内其他源的 iframe 同样带得上它（2026-12-05 打包版实测），
  //   令牌模式正是为了补上这一条。
  const expected = process.env.WORKBENCH_WRITE_TOKEN || 'workbench'
  if (write && req.headers['x-douyin-request'] !== expected) throw fail('写操作需要同源工作台请求', 403)
  return origin
}

export async function readJson(req, limit = 65_536) {
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) throw fail('需要 application/json', 415)
  const length = Number(req.headers['content-length'])
  if (Number.isFinite(length) && length > limit) throw fail('请求内容过大', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw fail('请求内容过大', 413)
    chunks.push(bytes)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { throw fail('JSON 格式无效', 400) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('请求内容必须是对象', 400)
  return body
}

// requestUpstream：转发到本机管道服务的调用（可注入，测试用）；与工作台前端 app.js 里的 request 不是同一个函数。
export function createHandler({ requestUpstream = requestPipeline, requestRaw = requestPipelineRaw, exportHtml = buildReportHtml, assets: assetMap = assets, llmBridge = null } = {}) {
  return async function handler(req, res) {
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\') || /%2e|%2f|%5c/i.test(req.url.split('?')[0])) throw fail('无效请求路径', 400)
      validateCaller(req, WRITE_METHODS.has(req.method))
      const url = new URL(req.url, `http://${req.headers.host}`)
      const rest = url.pathname === BASE ? '/' : url.pathname.startsWith(BASE + '/') ? url.pathname.slice(BASE.length) : null
      if (rest === null) throw fail('未找到', 404)
      const binary = /^\/api\/(?:downloads\/[a-zA-Z0-9_-]{1,128}\/(?:file|preview)|breakdowns\/[a-f0-9-]{36}\/(?:assets\/[A-Za-z0-9_-]+\.jpg|clone\.fcpxml|VIDEO\.md))$/.test(rest)
      const exploreMedia = /^\/api\/explore\/v1\/downloads\/[a-f0-9-]{36}\/(file|stream)$/.test(rest)
      if (binary || exploreMedia) {
        const query = url.searchParams
        if (exploreMedia && [...query].some(([key,value]) => query.getAll(key).length !== 1 ||
            (rest.endsWith('/file') ? key !== 'index' || !/^\d{1,3}$/.test(value)
              : key === 'key' ? value !== 'local' : key !== 'live' || !/^\d{1,3}$/.test(value)))) throw fail('媒体请求参数无效', 400)
        if ((exploreMedia ? req.method !== 'GET' : !['GET','HEAD'].includes(req.method)) || (!exploreMedia && url.search)) throw fail('文件请求无效', 405)
        const abort = new AbortController()
        const stop = () => { if (!res.writableEnded) abort.abort() }
        res.once('close', stop)
        try {
          const range = req.headers.range
          if (range && (typeof range !== 'string' || range.length > 80)) throw fail('范围请求无效', 416)
          const file = await requestRaw(req.method, upstreamTarget(rest.slice(4), query), { signal: abort.signal, stream: true, range })
          res.writeHead(file.status, {
            'content-type': file.contentType || 'application/octet-stream',
            ...(file.contentDisposition ? { 'content-disposition': file.contentDisposition } : {}),
            ...(file.contentLength != null ? { 'content-length': file.contentLength } : {}),
            ...(file.contentRange ? { 'content-range': file.contentRange } : {}),
            ...(file.acceptRanges ? { 'accept-ranges': file.acceptRanges } : {}),
            'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'", 'referrer-policy': 'no-referrer',
          })
          if (req.method === 'HEAD' || !file.stream) return res.end(file.bytes)
          await pipeline(file.stream, res)
          return
        } finally { res.off('close', stop) }
      }
      const reportExport = rest.match(/^\/api\/reports\/([a-zA-Z0-9_-]{1,128})\/export\.html$/)
      if (reportExport) {
        if (req.method !== 'GET' || url.search) throw fail('导出请求无效', 405)
        const result = await requestUpstream('GET', `/reports/${reportExport[1]}`)
        if (result.status !== 200) return respond(res, result.status, result.text)
        const html = await exportHtml(JSON.parse(result.text))
        return respond(res, 200, html, 'text/html; charset=utf-8', { 'content-disposition': `attachment; filename="douyin-review-${reportExport[1]}.html"` })
      }
      const blueprintExport = rest.match(/^\/api\/studio\/blueprints\/([0-9a-f-]{36})\/export\.html$/)
      if (blueprintExport) {
        if (req.method !== 'GET' || url.search) throw fail('导出请求无效', 405)
        const result = await requestUpstream('GET', `/studio/blueprints/${blueprintExport[1]}/export.html`)
        if (result.status !== 200) return respond(res, result.status, result.text)
        return respond(res, 200, result.text, 'text/html; charset=utf-8', {
          'content-disposition': `attachment; filename="med-sop-${blueprintExport[1].slice(0, 8)}.html"`,
        })
      }
      if (rest.startsWith('/api/')) {
        const path = rest.slice(4)
        const route = routes.find(([pattern]) => pattern.test(path))
        if (!route) throw fail('未开放的管道接口', 404)
        if (!route[1].includes(req.method)) throw fail(`不允许此请求方法（${req.method} ${path}；该接口支持：${route[1].join(' / ')}）`, 405)
        // 清空作品评论只对无后缀路径生效；`.csv` 是导出，只读
        if (req.method === 'DELETE' && path.endsWith('.csv')) throw fail('CSV 导出接口不可删除', 405)
        for (const key of url.searchParams.keys()) {
          if (key === 'revision' && req.method !== 'DELETE') throw fail('仅在删除项目时通过查询参数指定版本', 400)
          if (!route[2].includes(key) || url.searchParams.getAll(key).length !== 1) throw fail('不支持的查询参数', 400)
          if (url.searchParams.get(key).length > 2048) throw fail('查询参数过长', 400)
        }
        // DELETE 语义上无请求体：带不带 Content-Type 都放行，body 透传 undefined。
        const bodyLimit = path === '/imports/excel/preview' ? 3 * 1024 * 1024
          : path === '/creator/import' ? 33 * 1024 * 1024
          : path === '/creator/archives/import' ? 70 * 1024 * 1024
          : /^\/creator\/projects\/[a-f0-9-]{36}\/render$/.test(path) ? 16 * 1024 * 1024 : 65_536
        const body = WRITE_METHODS.has(req.method) && req.method !== 'DELETE' ? await readJson(req, bodyLimit) : undefined
        const abort = new AbortController()
        const stop = () => { if (!res.writableEnded) abort.abort() }
        res.once('close', stop)
        try {
          const target = upstreamTarget(path, url.searchParams)
          // CSV 判定：宽表导出 format=fullcsv 与 format=csv、.csv 路径同属 CSV。
          const csv = path.endsWith('.csv') || ['csv', 'fullcsv'].includes(url.searchParams.get('format'))
          if (csv && (req.method === 'GET' || req.method === 'HEAD')) {
            // ⚠️ CSV 必须走字节流：response.text() 按 UTF-8 解码时会剥掉 BOM，
            //   转发出去的文件首字节变成「作」字（E4 BD 9C），Windows Excel 打开即乱码。
            const result = await requestRaw(req.method, target, { signal: abort.signal })
            if (result.status !== 200) return respond(res, result.status, result.bytes.toString('utf8'))
            return respond(res, 200, result.bytes, 'text/csv; charset=utf-8', {
              // 透传管道给的文件名（如 comments-full-2026-12-05.csv），不要统一改名。
              'content-disposition': result.contentDisposition || 'attachment; filename="douyin-data.csv"',
            })
          }
          const upstreamTimeout = path === '/douyin/session/connect' ? 420_000
            : path === '/douyin/session/confirm' ? 300_000
            : path === '/explore/request' ? 180_000
            : path === '/creator/archives/import' ? 300_000
            : /^\/creator\/projects\/[a-f0-9-]{36}\/archive$/.test(path) ? 300_000
            : path === '/douyin/session/activate' ? 65_000
            : undefined
          const upstreamOptions = { signal: abort.signal, ...(upstreamTimeout ? { timeoutMs: upstreamTimeout } : {}), ...(llmBridge ? { llmBridge } : {}) }
          const result = await requestUpstream(req.method, target, body, upstreamOptions)
          return respond(res, result.status, result.text, csv && result.status === 200 ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
            csv && result.status === 200 ? { 'content-disposition': 'attachment; filename="douyin-data.csv"' } : {})
        } finally { res.off('close', stop) }
      }
      if (!['GET', 'HEAD'].includes(req.method)) throw fail(`不允许此请求方法（${req.method} ${rest}；静态资源仅支持 GET）`, 405)
      const asset = assetMap.get(rest)
      if (!asset) throw fail('未找到', 404)
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(asset[0]) || asset[0].includes('..')) throw fail('未找到', 404)
      let content
      try {
        content = await readFile(new URL(`../dashboard/${asset[0]}`, import.meta.url))
      } catch {
        // 随包资源缺失（安装副本不完整）是「找不到」，不是管道故障：回 404 + 可读原因，别用 502 误导排障。
        throw Object.assign(fail(`静态资源缺失：${asset[0]}，安装副本可能不完整，请重新安装插件包`, 404), { code: 'asset_not_found' })
      }
      return respond(res, 200, req.method === 'HEAD' ? '' : content, asset[1].startsWith('text/') ? `${asset[1]}; charset=utf-8` : asset[1], {
        // ⚠️ 静态资源必须 no-store：面板是「本地自用工具」，改完代码刷新页面就要生效。
        //   带 ?v= 版本号只是兜底（开发者仍可能忘记 bump）→ 直接不缓存最省事。
        'cache-control': 'no-store, must-revalidate',
        // 页面没有内联脚本、内联样式块，也不写 style 属性：脚本和样式只来自上面白名单里的随包文件，
        // 所以不需要放行任何内联内容（nonce 与 style-src-attr 'unsafe-inline' 都不开）。
        'content-security-policy': rest === '/explore/index.html' || rest === '/living-report/index.html'
          ? "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob: https://*.douyinpic.com https://*.byteimg.com https://*.douyincdn.com https://*.douyinvod.com https://*.bytedance.com https://*.bytedance.net https://*.amemv.com https://*.pstatp.com https://*.ibytedtos.com https://*.snssdk.com; media-src 'self' blob: https://*.douyinvod.com https://*.douyincdn.com; font-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
          : `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; font-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'`,
      })
    } catch (error) {
      if (res.headersSent) { if (!res.writableEnded) res.destroy(); return }
      if (!res.destroyed && !res.writableEnded) json(res, error.status || 502, { error: error.code || 'request_failed', message: error.message || '请求失败' })
    }
  }
}

export function bundledSkills() {
  const definitions = [
    ['douyin-collect', '管理抖音采集关键词、导入内部矩阵链接、追踪任务、查询原始作品评论及导出。'],
    ['douyin-interaction-review', '从已入库数据创建固定内容复盘快照，查看互动与采集完整性，导出离线交互 HTML。'],
    ['hook-lab', '医美爆款短视频黄金3秒钩子解剖、评论痛点提取与脚本叙事结构逆向拆解（对标 SkillHub hook-lab）。'],
    ['med-topic-radar', '基于新氧医美百科(soyoung.com/itemk)项目图谱与抖音热门互动数据生成高转化医美自媒体热点选题。'],
    ['douyin-media-dl', '通过本机采集助手采集抖音作品并异步下载无水印视频/图文素材到本地。'],
    ['med-clone-studio', '结合医美三大IP人设（医生/美学顾问/求美日志）生成爆款结构合规克隆分镜脚本与医疗违禁词自检。'],
    ['video-watch', '基于轻量关键帧抽样与切点节奏的短视频视听证据拆解、多标杆横向对照与医美克隆方向规划（借鉴 claude-video /watch 方法论）。'],
  ]
  return definitions.map(([skillName, description]) => {
    const locator = new URL(`../skills/${skillName}/SKILL.md`, import.meta.url)
    return { name: skillName, description, provider: 'dsh-douyin-pipeline', source: 'bundled', rank: 600,
      invocation: { userInvocable: true, modelInvocable: true }, path: fileURLToPath(locator), locator: fileURLToPath(locator),
      resourceBase: { kind: 'directory', path: fileURLToPath(new URL('.', locator)) } }
  })
}

export function apply(ctx) {
  const llmBridge = createDshLlmBridge(ctx)
  ctx.effect(() => {
    setActiveLlmBridge(llmBridge)
    return () => {
      setActiveLlmBridge(null)
      void llmBridge.close()
    }
  }, 'douyin-dsh-llm-bridge')
  for (const tool of TOOLS) ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: BASE, handler: createHandler({ llmBridge }) }), 'douyin-workbench-route')
  const candidates = bundledSkills()
  ctx.effect(() => ctx.skills.registerProvider(() => ({
    name: 'dsh-douyin-pipeline',
    list: async () => candidates,
    get: async selected => {
      const candidate = candidates.find(item => item.name === selected.name)
      if (!candidate) return undefined
      const content = (await readFile(candidate.locator, 'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
      const { rank, locator, ...summary } = candidate
      return { ...summary, content }
    },
  })), 'douyin-bundled-skills')
}
