import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHandler, readJson, apply, bundledSkills } from '../lib/index.js'
import { TOOLS } from '../lib/tools.js'
import { TOOL_NAMES } from '../lib/tool-manifest.js'
import { buildReportHtml } from '../lib/report-export.js'
import { renderReport, safeWorkUrl, escapeHtml } from '../dashboard/report-view.js'
import { snapshot } from './fixture.mjs'

async function fixture(t, implementation, rawImplementation, assetMap) {
  const calls = []
  const server = createServer(createHandler({
    requestUpstream: async (...args) => {
      calls.push(args)
      return implementation ? implementation(...args) : { status: 200, text: JSON.stringify({ ok: true }), contentType: 'application/json' }
    },
    // CSV 走字节流：默认把上游结果转成字节（保留 BOM），形状与真实 requestPipelineRaw 一致。
    requestRaw: async (...args) => {
      calls.push(args)
      if (rawImplementation) return rawImplementation(...args)
      const result = implementation ? await implementation(...args) : { status: 200, text: JSON.stringify({ ok: true }), contentType: 'application/json' }
      return { status: result.status, contentType: result.contentType || 'text/csv', contentDisposition: result.contentDisposition || '', bytes: Buffer.from(result.text ?? '', 'utf8') }
    },
    ...(assetMap ? { assets: assetMap } : {}),
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { calls, origin, url: origin + '/douyin-pipeline', write: { Origin: origin, 'X-Douyin-Request': 'workbench', 'Content-Type': 'application/json' } }
}

test('same-origin writes preserve method, route and body while stripping caller credentials', async t => {
  const f = await fixture(t)
  const response = await fetch(f.url + '/api/keywords/2', { method: 'PATCH', headers: { ...f.write, Authorization: 'Bearer caller-secret' }, body: JSON.stringify({ word: '面提', enabled: false }) })
  assert.equal(response.status, 200)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].slice(0, 3), ['PATCH', '/keywords/2', { word: '面提', enabled: false }])
  assert.deepEqual(Object.keys(f.calls[0][3]), ['signal'])
})

test('cross-origin and form submissions never reach pipeline', async t => {
  const f = await fixture(t)
  const variants = [
    { ...f.write, Origin: 'https://evil.example' },
    { ...f.write, Origin: 'null' },
    { 'Content-Type': 'application/json' },
    { ...f.write, 'X-Douyin-Request': 'other' },
    { ...f.write, 'Sec-Fetch-Site': 'cross-site' },
    { ...f.write, 'Content-Type': 'text/plain' },
    { ...f.write, 'Content-Type': 'application/jsonx' },
  ]
  for (const headers of variants) {
    const response = await fetch(f.url + '/api/jobs/keyword-search', { method: 'POST', headers, body: '{}' })
    assert.ok([403, 415].includes(response.status))
  }
  assert.equal(f.calls.length, 0)
})

test('desktop shell forwards writes without Origin: the request marker alone admits them', async t => {
  const f = await fixture(t)
  // protocol.handle never sees the browser's Origin, so a shell write arrives with the marker only
  const shell = { 'X-Douyin-Request': 'workbench', 'Content-Type': 'application/json' }
  const created = await fetch(f.url + '/api/keywords', { method: 'POST', headers: shell, body: JSON.stringify({ word: '热玛吉' }) })
  assert.equal(created.status, 200)
  const removed = await fetch(f.url + '/api/keywords/3', { method: 'DELETE', headers: shell })
  assert.equal(removed.status, 200)
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['POST', '/keywords'], ['DELETE', '/keywords/3']])
  // a cross-site page cannot obtain the marker without a preflight, and preflights are never approved
  const preflight = await fetch(f.url + '/api/keywords', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-douyin-request, content-type' } })
  assert.equal(preflight.status, 403)
  assert.equal(preflight.headers.get('access-control-allow-origin'), null)
  assert.equal(f.calls.length, 2)
})

test('with a host token the header must carry that per-launch token, not the static marker', async t => {
  const previous = process.env.WORKBENCH_WRITE_TOKEN
  process.env.WORKBENCH_WRITE_TOKEN = 'launch-token-1'
  t.after(() => { if (previous === undefined) delete process.env.WORKBENCH_WRITE_TOKEN; else process.env.WORKBENCH_WRITE_TOKEN = previous })
  const f = await fixture(t)
  // 旧静态标记不再放行：宿主只认本次启动下发的令牌
  const stale = await fetch(f.url + '/api/keywords', { method: 'POST', headers: { 'X-Douyin-Request': 'workbench', 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(stale.status, 403)
  assert.equal(f.calls.length, 0)
  const good = await fetch(f.url + '/api/keywords', { method: 'POST', headers: { 'X-Douyin-Request': 'launch-token-1', 'Content-Type': 'application/json' }, body: JSON.stringify({ word: '热玛吉' }) })
  assert.equal(good.status, 200)
  assert.deepEqual(f.calls[0].slice(0, 2), ['POST', '/keywords'])
})

test('without a host token the static workbench marker keeps admitting writes', async t => {
  delete process.env.WORKBENCH_WRITE_TOKEN
  const f = await fixture(t)
  const response = await fetch(f.url + '/api/keywords', { method: 'POST', headers: { 'X-Douyin-Request': 'workbench', 'Content-Type': 'application/json' }, body: JSON.stringify({ word: '超声炮' }) })
  assert.equal(response.status, 200)
  assert.deepEqual(f.calls[0].slice(0, 2), ['POST', '/keywords'])
})

test('route and query allowlist rejects arbitrary paths, methods, duplicate keys and encoded paths', async t => {
  const f = await fixture(t)
  for (const path of ['/api/admin', '/api/works?url=x&url=y', '/api/works?target=http://evil.example', '/api/%2e%2e/config.json', '/config.json']) {
    const result = await fetch(f.url + path)
    assert.ok([400, 404].includes(result.status), `${path}: ${result.status}`)
  }
  const method = await fetch(f.url + '/api/works', { method: 'POST', headers: f.write, body: '{}' })
  assert.equal(method.status, 405)
  assert.equal(f.calls.length, 0)
})

test('input failures return actionable errors and request body is byte-limited', async t => {
  const f = await fixture(t)
  for (const [body, expected] of [['{bad', 400], ['[]', 400], ['null', 400], [JSON.stringify({ word: '词'.repeat(24000) }), 413]]) {
    const response = await fetch(f.url + '/api/keywords', { method: 'POST', headers: f.write, body })
    assert.equal(response.status, expected)
  }
  assert.equal(f.calls.length, 0)
  const req = { headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield Buffer.alloc(50); yield Buffer.alloc(51) } }
  await assert.rejects(() => readJson(req, 100), error => error.status === 413)
})

test('upstream status is preserved and CSV keeps its BOM bytes without JSON conversion', async t => {
  const f = await fixture(t, async (_method, path) => path.includes('csv')
    ? { status: 200, text: '\ufeff作品,评论\r\n1,"中文,内容"', contentType: 'text/csv', contentDisposition: 'attachment; filename="works-2026-12-05.csv"' }
    : { status: 409, text: '{"error":"keyword_source_managed"}' })
  const denied = await fetch(f.url + '/api/keywords')
  assert.equal(denied.status, 409)
  assert.equal((await denied.json()).error, 'keyword_source_managed')
  const csv = await fetch(f.url + '/api/works?source=internal&format=csv')
  assert.match(csv.headers.get('content-type'), /text\/csv/)
  assert.match(csv.headers.get('content-disposition'), /attachment/)
  // 字节层断言：text() 会剥掉 BOM，用它断言会误判「有 BOM」。
  const bytes = Buffer.from(await csv.arrayBuffer())
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  assert.match(bytes.toString('utf8'), /中文,内容/)
})

test('宽表导出 format=fullcsv 按 CSV 处理并透传管道给的文件名', async t => {
  const f = await fixture(t, async (_method, path) => path.includes('fullcsv')
    ? { status: 200, text: '\ufeff评论ID,医美分类\r\n1,未分类', contentType: 'text/csv', contentDisposition: 'attachment; filename="comments-full-2026-12-05.csv"' }
    : { status: 200, text: '{"ok":true}', contentType: 'application/json' })
  const response = await fetch(f.url + '/api/comments?format=fullcsv')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/csv/)
  assert.match(response.headers.get('content-disposition'), /comments-full/)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].slice(0, 2), ['GET', '/comments?format=fullcsv'])
})

test('按作品读/清空评论仍是同一条合并路由，GET 与 DELETE 都能到管道', async t => {
  const f = await fixture(t, async () => ({ status: 200, text: JSON.stringify({ ok: true }), contentType: 'application/json' }))
  assert.equal((await fetch(f.url + '/api/works/123/comments')).status, 200)
  assert.equal((await fetch(f.url + '/api/works/123/comments', { method: 'DELETE', headers: f.write })).status, 200)
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['GET', '/works/123/comments'], ['DELETE', '/works/123/comments']])
})

test('白名单里有但随包文件缺失时回 404 与可读原因，不再报 502', async t => {
  const f = await fixture(t, undefined, undefined, new Map([['/missing-asset.js', ['missing-asset.js', 'text/javascript']]]))
  const response = await fetch(f.url + '/missing-asset.js')
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.error, 'asset_not_found')
  assert.match(body.message, /缺失/)
})

test('report deletion is proxied to the pipeline and absent ids stay 404', async t => {
  const f = await fixture(t, async () => ({ status: 200, text: JSON.stringify({ ok: true, deleted: snapshot.id }) }))
  const response = await fetch(f.url + `/api/reports/${snapshot.id}`, { method: 'DELETE', headers: f.write })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, deleted: snapshot.id })
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['DELETE', `/reports/${snapshot.id}`]])
})

test('report export reads only one saved snapshot and does not mutate or collect', async t => {
  const f = await fixture(t, async () => ({ status: 200, text: JSON.stringify(snapshot) }))
  const response = await fetch(f.url + `/api/reports/${snapshot.id}/export.html`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-disposition'), /attachment/)
  const html = await response.text()
  assert.match(html, /connect-src 'none'/)
  assert.match(html, /固定内容复盘/)
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['GET', `/reports/${snapshot.id}`]])
})

test('static dashboard entry exposes only packaged assets with restrictive CSP', async t => {
  const f = await fixture(t)
  const response = await fetch(f.url + '/')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/)
  assert.match(await response.text(), /作品与评论/)
  assert.equal((await fetch(f.url + '/app.js', { method: 'HEAD' })).status, 200)
  assert.equal(f.calls.length, 0)
})

test('plugin registers and disposes each owned route, tool and skill provider', async () => {
  const records = { tools: new Map(), routes: [], providers: new Map() }, disposers = []
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    tools: { register(tool) { records.tools.set(tool.name, tool); return () => records.tools.delete(tool.name) } },
    webServer: { register(route) { records.routes.push(route); return () => records.routes.splice(records.routes.indexOf(route), 1) } },
    skills: { registerProvider(create) { const provider = create(); records.providers.set(provider.name, provider); return () => records.providers.delete(provider.name) } },
  }
  apply(ctx)
  assert.equal(records.tools.size, TOOL_NAMES.length)
  assert.deepEqual([...records.tools.keys()].sort(), [...TOOL_NAMES].sort())
  assert.equal(records.routes.length, 1)
  const provider = records.providers.get('dsh-douyin-pipeline')
  const candidates = await provider.list()
  assert.equal(candidates.length, 7)
  for (const candidate of candidates) {
    assert.equal(typeof candidate.path, 'string')
    assert.equal(candidate.rank, 600)
    const definition = await provider.get(candidate)
    assert.ok(definition.content.length > 100)
    assert.equal(definition.rank, undefined)
    assert.equal(definition.locator, undefined)
    assert.equal(definition.path, candidate.path)
    assert.ok(!definition.content.startsWith('---'))
  }
  assert.equal(await provider.get({ name: 'unknown', locator: '/etc/passwd' }), undefined)
  disposers.reverse().forEach(dispose => dispose())
  assert.equal(records.tools.size, 0); assert.equal(records.routes.length, 0); assert.equal(records.providers.size, 0)
})

test('report rendering preserves unknown metrics, coverage, overlapping sources and empty snapshots', () => {
  const before = JSON.stringify(snapshot)
  const html = renderReport(snapshot)
  assert.match(html, /未获取/)
  assert.match(html, /已知 0 \/ 2/)
  assert.match(html, /不能直接相加/)
  assert.match(html, /comments_page_budget/)
  assert.equal(JSON.stringify(snapshot), before)
  const empty = structuredClone(snapshot)
  empty.works = []; empty.keywords = []; empty.metrics.works = 0
  assert.match(renderReport(empty), /空快照没有可推导/)
  assert.throws(() => renderReport({ schemaVersion: 2 }), /不支持/)
})

test('malicious raw content stays text in both live and single HTML reports', async () => {
  const payload = structuredClone(snapshot)
  payload.title = '</title><script>globalThis.pwned=1</script>'
  payload.works[0].caption = '</script><img src=x onerror=alert(1)>'
  payload.works[0].url = 'javascript:alert(1)'
  payload.keywords[0].word = '<svg onload=alert(1)>'
  const rendered = renderReport(payload)
  assert.ok(!rendered.includes('<img src=x'))
  assert.ok(!rendered.includes('href="javascript:'))
  assert.match(rendered, /&lt;svg/)
  const html = await buildReportHtml(payload)
  assert.equal((html.match(/<script>/g) || []).length, 1)
  assert.equal((html.match(/<\/script>/g) || []).length, 1)
  assert.match(html, /\\u003c\/script>/)
  assert.ok(!html.includes('<script src='))
  assert.equal(safeWorkUrl('https://evil.example/?douyin.com'), null)
  assert.equal(safeWorkUrl('https://douyin.com.evil.example/a'), null)
  assert.equal(safeWorkUrl('https://www.douyin.com/video/123'), 'https://www.douyin.com/video/123')
  assert.equal(escapeHtml('"<&'), '&quot;&lt;&amp;')
})

test('offline report freezes snapshot values without fetch or external dependencies', async () => {
  const source = structuredClone(snapshot)
  const html = await buildReportHtml(source)
  source.metrics.likes.value = 999999
  assert.ok(html.includes('"value":120'))
  assert.ok(!html.includes('"value":999999'))
  assert.ok(!/\bfetch\s*\(/.test(html))
  assert.match(html, /prefers-reduced-motion/)
  assert.match(html, /PageDown/)
  const { Script } = await import('node:vm')
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1]
  assert.doesNotThrow(() => new Script(script))
})

test('manifest packages skills and both entrypoints', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  // 版本号只有一个来源：package.json / package-lock / 页脚显示必须一致。
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  for (const file of ['skills', 'dashboard', 'lib', 'LICENSE']) assert.ok(pkg.files.includes(file))
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(bundledSkills().length, 7)
  assert.equal(new Set(TOOLS.map(tool => tool.name)).size, TOOLS.length)
})

test('packed tarball holds only shipped runtime files, never tool state, caches or local data', async t => {
  // 取 npm pack 的真实清单（只列目录，不写文件）：开发机上的钩子状态、依赖目录和历史产物都不能进包。
  const candidates = process.env.npm_execpath ? [[process.execPath, process.env.npm_execpath]] : []
  for (const npm of ['npm', '/usr/local/bin/npm']) candidates.push([npm])
  let packed
  let lastError
  for (const [command, ...args] of candidates) {
    try {
      const output = execFileSync(command, [...args, 'pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
      packed = JSON.parse(output)[0].files.map(file => file.path)
      break
    } catch (error) { lastError = error }
  }
  if (!packed) return t.skip(`npm 不可用，未检查打包清单：${lastError.message}`)
  for (const path of packed) assert.ok(!/(^|\/)\.|node_modules|\.tgz$|^config\.json$|^data\//.test(path), path)
  for (const path of ['lib/index.js', 'lib/client.js', 'dashboard/index.html', 'dashboard/router.js', 'dashboard/styles.css', 'dashboard/report.css',
    'licenses/LUCIDE-LICENSE.txt', 'cordis.patch.yml', 'skills/douyin-collect/SKILL.md', 'skills/med-topic-radar/SKILL.md']) assert.ok(packed.includes(path), path)
  assert.equal(packed.length, new Set(packed).size)
})

test('exchange route allowlist preserves scoped IDs, filters and read/write methods', async t => {
  const f = await fixture(t)
  const routes = [['GET','/accounts?q=作者&source=all&limit=30&offset=0'],['GET','/comments?workId=123&level=reply&format=csv'],['GET','/imports'],['GET','/imports/batch-1'],['POST','/bitable/schema'],['POST','/imports/bitable/preview'],['POST','/imports/batch-1/remap'],['POST','/imports/batch-1/commit'],['POST','/writebacks/preview'],['POST','/writebacks/plan-1/execute'],['GET','/writebacks/plan-1']]
  for (const [method,path] of routes) assert.equal((await fetch(f.url+'/api'+path,{method,...(method==='POST'?{headers:f.write,body:'{}'}:{})})).status,200)
  assert.equal(f.calls.length,routes.length)
  for (const path of ['/api/accounts?url=arbitrary','/api/comments?level=all&level=reply','/api/imports/batch-1/raw','/api/writebacks/plan-1/delete']) assert.ok([400,404].includes((await fetch(f.url+path)).status))
})

test('only Excel preview accepts a larger bounded JSON body; same-origin protection still applies', async t => {
  const f=await fixture(t)
  const body=JSON.stringify({filename:'fixture.xlsx',contentBase64:'A'.repeat(70000)})
  assert.equal((await fetch(f.url+'/api/imports/excel/preview',{method:'POST',headers:f.write,body})).status,200)
  assert.equal((await fetch(f.url+'/api/imports/bitable/preview',{method:'POST',headers:f.write,body})).status,413)
  assert.equal((await fetch(f.url+'/api/imports/excel/preview',{method:'POST',headers:{...f.write,Origin:'https://foreign.example'},body})).status,403)
  assert.equal((await fetch(f.url+'/api/imports/excel/preview',{method:'POST',headers:f.write,body:JSON.stringify({contentBase64:'A'.repeat(3*1024*1024)})})).status,413)
  assert.equal(f.calls.length,1)
})

test('individual task control routes remain exact and distinct from global resume',async t=>{
  const f=await fixture(t)
  for(const action of ['pause','resume','terminate']) {
    const response=await fetch(f.url+`/api/jobs/full-job/${action}`,{method:'POST',headers:f.write,body:'{}'})
    assert.equal(response.status,200)
    assert.deepEqual(f.calls.at(-1).slice(0,3),['POST',`/jobs/full-job/${action}`,{}])
  }
  // DELETE 语义上无请求体：插件放行 body=undefined，管道端 DELETE 也不读 body。
  assert.equal((await fetch(f.url+'/api/jobs/full-job',{method:'DELETE',headers:f.write,body:'{}'})).status,200)
  assert.deepEqual(f.calls.at(-1).slice(0,3),['DELETE','/jobs/full-job',undefined])
  for(const path of ['/api/jobs/full-job/restart','/api/jobs/full-job/pause?force=true','/api/jobs/full-job/pause/extra']) assert.ok([400,404].includes((await fetch(f.url+path,{method:'POST',headers:f.write,body:'{}'})).status))
  assert.equal((await fetch(f.url+'/api/jobs/full-job/pause')).status,405)
  assert.equal(f.calls.length,4)
})

test('med studio routes, binary download stream and med-studio.js asset work safely', async t => {
  const sampleBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
  const f = await fixture(t, undefined, async () => ({
    status: 200,
    contentType: 'video/mp4',
    contentDisposition: 'attachment; filename="demo.mp4"',
    bytes: sampleBytes,
  }))
  assert.equal((await fetch(f.url + '/med-studio.js')).status, 200)
  assert.equal((await fetch(f.url + '/api/soyoung/items?kind=project&category=光电抗衰')).status, 200)
  assert.equal((await fetch(f.url + '/api/works?sort=digg_desc')).status, 200)
  assert.equal((await fetch(f.url + '/api/studio/topic-radar', { method: 'POST', headers: f.write, body: JSON.stringify({ category: '光电抗衰' }) })).status, 200)
  const dlRes = await fetch(f.url + '/api/downloads/dl-123/file')
  assert.equal(dlRes.status, 200)
  assert.equal(dlRes.headers.get('content-type'), 'video/mp4')
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), sampleBytes)
})

test('benchmark comparison and offline SOP HTML export proxy cleanly with strict allowlists', async t => {
  const f = await fixture(t, async (method, path) => {
    if (path.endsWith('/export.html')) {
      return { status: 200, text: '<!doctype html><html><body>SOP</body></html>', contentType: 'text/html' }
    }
    return { status: 201, text: JSON.stringify({ blueprint: { blueprint_id: '22222222-2222-4222-8222-222222222222' } }), contentType: 'application/json' }
  })
  const cmpRes = await fetch(f.url + '/api/studio/benchmark-compare', {
    method: 'POST', headers: f.write, body: JSON.stringify({ workIds: ['7400000000000000101', '7400000000000000102'] }),
  })
  assert.equal(cmpRes.status, 201)
  const expRes = await fetch(f.url + '/api/studio/blueprints/22222222-2222-4222-8222-222222222222/export.html')
  assert.equal(expRes.status, 200)
  assert.match(expRes.headers.get('content-disposition'), /med-sop-22222222\.html/)
  assert.match(await expRes.text(), /SOP/)
})

test('explore hot-topics route proxies allowlisted query params and rejects invalid methods', async t => {
  const f = await fixture(t, async () => ({
    status: 200,
    text: JSON.stringify({ categories: ['光电抗衰'], habitTopics: [], encyclopediaTopics: [], hotWorks: [] }),
    contentType: 'application/json',
  }))
  const ok = await fetch(f.url + '/api/explore/hot-topics?category=' + encodeURIComponent('光电抗衰') + '&refresh=1&limit=10')
  assert.equal(ok.status, 200)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0][0], 'GET')
  assert.equal(f.calls[0][1], '/explore/hot-topics?category=%E5%85%89%E7%94%B5%E6%8A%97%E8%A1%B0&refresh=1&limit=10')

  const badMethod = await fetch(f.url + '/api/explore/hot-topics', { method: 'POST', headers: f.write, body: '{}' })
  assert.equal(badMethod.status, 405)
  const badQuery = await fetch(f.url + '/api/explore/hot-topics?unknown=1')
  assert.equal(badQuery.status, 400)
  assert.equal(f.calls.length, 1)
})

test('living-report static assets and API routes enforce CSP and proxy allowlists', async t => {
  const f = await fixture(t, async (method, path, body) => ({
    status: 200,
    text: JSON.stringify({ ok: true, method, path, body: body ?? null }),
    contentType: 'application/json',
  }))

  const htmlRes = await fetch(f.url + '/living-report/index.html')
  assert.equal(htmlRes.status, 200)
  assert.match(htmlRes.headers.get('content-security-policy'), /img-src 'self' data: blob: .*douyinpic\.com.*ibytedtos\.com/)
  assert.match(await htmlRes.text(), /living-report\.js/)

  const jsRes = await fetch(f.url + '/living-report/living-report.js', { method: 'HEAD' })
  assert.equal(jsRes.status, 200)
  const cssRes = await fetch(f.url + '/living-report/living-report.css', { method: 'HEAD' })
  assert.equal(cssRes.status, 200)
  const hostRes = await fetch(f.url + '/living-report-host.js', { method: 'HEAD' })
  assert.equal(hostRes.status, 200)

  const snapRes = await fetch(f.url + '/api/living-report/snapshot')
  assert.equal(snapRes.status, 200)
  assert.deepEqual(f.calls[0].slice(0, 2), ['GET', '/living-report/snapshot'])

  const syncRes = await fetch(f.url + '/api/living-report/sync', {
    method: 'POST',
    headers: f.write,
    body: JSON.stringify({ mode: 'direct' }),
  })
  assert.equal(syncRes.status, 200)
  assert.deepEqual(f.calls[1].slice(0, 3), ['POST', '/living-report/sync', { mode: 'direct' }])

  const forbiddenSync = await fetch(f.url + '/api/living-report/sync', {
    method: 'POST',
    headers: { Origin: f.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'direct' }),
  })
  assert.equal(forbiddenSync.status, 403)
})

test('douyin session in-modal auth proxy routes enforce allowlist and methods', async t => {
  const f = await fixture(t, async (method, path, body) => ({
    status: 200,
    text: JSON.stringify({ ok: true, method, path, body: body ?? null }),
    contentType: 'application/json',
  }))

  for (const route of ['/douyin/session/sources', '/douyin/session/qrcode', '/douyin/session/verification']) {
    const res = await fetch(f.url + '/api' + route)
    assert.equal(res.status, 200)
    assert.deepEqual(f.calls.at(-1).slice(0, 2), ['GET', route])
  }

  for (const [route, payload] of [
    ['/douyin/session/connect', { browser: 'app' }],
    ['/douyin/session/confirm', { id: '11111111-1111-4111-8111-111111111111', readPermissions: { videos: true, chat: false } }],
    ['/douyin/session/cancel', { id: '11111111-1111-4111-8111-111111111111' }],
    ['/douyin/session/verification', { action: 'choose' }],
    ['/douyin/session/login-window', {}],
    ['/douyin/session/activate', { accountId: 'default' }],
  ]) {
    const res = await fetch(f.url + '/api' + route, { method: 'POST', headers: f.write, body: JSON.stringify(payload) })
    assert.equal(res.status, 200)
    assert.deepEqual(f.calls.at(-1).slice(0, 3), ['POST', route, payload])
  }
  assert.equal(f.calls.find(([, p]) => p === '/douyin/session/connect')[3].timeoutMs, 420_000)
  assert.equal(f.calls.find(([, p]) => p === '/douyin/session/confirm')[3].timeoutMs, 300_000)
  assert.equal(f.calls.find(([, p]) => p === '/douyin/session/activate')[3].timeoutMs, 65_000)

  assert.equal((await fetch(f.url + '/api/douyin/session/connect')).status, 405)
  assert.equal((await fetch(f.url + '/api/douyin/session/sources', { method: 'POST', headers: f.write, body: '{}' })).status, 405)
  assert.equal((await fetch(f.url + '/api/douyin/session/unknown', { method: 'POST', headers: f.write, body: '{}' })).status, 404)
})

test('breakdowns and blueprints pagination/filter query parameters pass proxy allowlist', async t => {
  const f = await fixture(t, async () => ({
    status: 200,
    text: JSON.stringify({ items: [], total: 0, counts: { all: 0, ai_viral: 0, hook: 0 } }),
    contentType: 'application/json',
  }))
  const dlId = '11111111-1111-4111-8111-111111111111'
  const bdRes = await fetch(`${f.url}/api/breakdowns?type=all&workId=7000000001234567890&downloadId=${dlId}&limit=12&offset=12`)
  assert.equal(bdRes.status, 200)
  assert.equal(f.calls.at(-1)[1], `/breakdowns?type=all&workId=7000000001234567890&downloadId=${dlId}&limit=12&offset=12`)

  const bpRes = await fetch(`${f.url}/api/studio/blueprints?kind=hook_lab&limit=15&offset=15`)
  assert.equal(bpRes.status, 200)
  assert.equal(f.calls.at(-1)[1], '/studio/blueprints?kind=hook_lab&limit=15&offset=15')

  assert.equal((await fetch(`${f.url}/api/breakdowns?unexpected=1`)).status, 400)
})
