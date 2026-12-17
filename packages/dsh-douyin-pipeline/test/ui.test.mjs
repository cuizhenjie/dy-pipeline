import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { runInNewContext } from 'node:vm'
import { createHandler } from '../lib/index.js'
import { Badge, Reason, EmptyState, Field, StatCard, TaskItemLabel, formatTimestamp, CommentCard, beginBusy, setDisabled } from '../dashboard/components.js'
import { commentsExportFileName, commentsExportUrl, importStatusLabel, mappingOptions, statusLabel, writebackFieldAllowed } from '../dashboard/exchange.js'
import { renderReport, explainCode, escapeHtml } from '../dashboard/report-view.js'
import { createMaterialLibrary } from '../dashboard/material-library.js'
import { matchReport, reportHash } from '../dashboard/router.js'
import { buildReportHtml } from '../lib/report-export.js'
import { snapshot } from './fixture.mjs'

const source = path => readFile(new URL(`../dashboard/${path}`, import.meta.url), 'utf8')
// 随包的界面文件（lib/index.js 静态白名单去掉根路径）；其中 modules 是页面之间的 ES 模块。
const shipped = ['creator.js', 'creator.css', 'explore-host.js', 'explore/index.html', 'explore/explore.js', 'explore/explore.css', 'explore/workbench.css', 'living-report-host.js', 'living-report/index.html', 'living-report/living-report.js', 'living-report/living-report.css', 'app.js', 'exchange.js', 'med-studio.js', 'studio-workflow.js', 'material-library.js', 'video-breakdown.js', 'work-analysis.js', 'breakdown-storyboard.js', 'clone-plan.js', 'settings.js', 'douyin-session.js', 'components.js', 'report-view.js', 'router.js', 'styles.css', 'report.css', 'creative.css', 'work-analysis.css',
  'fonts/dm-sans-latin.woff2', 'fonts/martian-mono-latin.woff2', 'fonts/lustria-latin.woff2']
const modules = ['creator.js', 'explore-host.js', 'living-report-host.js', 'app.js', 'exchange.js', 'med-studio.js', 'studio-workflow.js', 'material-library.js', 'video-breakdown.js', 'work-analysis.js', 'breakdown-storyboard.js', 'clone-plan.js', 'settings.js', 'douyin-session.js', 'components.js', 'report-view.js', 'router.js']

// 起一个只服务静态文件的工作台：任何转发到管道的请求都算失败。
async function serve(t) {
  const workbench = { origin: '', upstreamCalls: 0 }
  const server = createServer(createHandler({ requestUpstream: async () => { workbench.upstreamCalls++; throw Error('unexpected upstream call') } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  workbench.origin = `http://127.0.0.1:${server.address().port}/douyin-pipeline`
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return workbench
}

test('workbench ships only whitelisted local files and its policy allows no inline script or style', async t => {
  const workbench = await serve(t)
  const page = await fetch(`${workbench.origin}/`)
  const html = await page.text()
  const csp = page.headers.get('content-security-policy')
  assert.match(csp, /script-src 'self';/)
  assert.match(csp, /style-src 'self';/)
  assert.match(csp, /connect-src 'self';/)
  for (const loose of ['unsafe-inline', 'unsafe-eval', 'nonce-', 'http']) assert.ok(!csp.includes(loose), loose)
  assert.ok(!html.includes('__STYLE_NONCE__') && !html.includes('style-nonce'))
  assert.ok(!/<style\b|<script(?![^>]*\ssrc=)|\son[a-z]+=/i.test(html), 'page carries no inline style, inline script or event handler')
  // 页面直接引用的文件、以及模块导入图里的每个文件，都必须在随包清单内；清单外的路径一律 404。
  const referenced = [...html.matchAll(/(?:href|src)="\/douyin-pipeline\/([^"?]+)/g)].map(match => match[1])
  for (const path of referenced) assert.ok(shipped.includes(path), path)
  for (const path of ['app.js', 'styles.css', 'report.css']) assert.ok(referenced.includes(path), path)
  for (const path of shipped) assert.equal((await fetch(`${workbench.origin}/${path}`)).status, 200, path)
  for (const module of modules) {
    const code = await (await fetch(`${workbench.origin}/${module}`)).text()
    for (const [, spec] of code.matchAll(/from '\.\/([\w.-]+\.js)'/g)) assert.ok(modules.includes(spec), `${module} → ${spec}`)
  }
  for (const gone of ['/generated/rare-islands.js', '/generated/rare.css', '/generated/components.js', '/src/ui/components.js', '/index.html', '/package.json'])
    assert.equal((await fetch(workbench.origin + gone)).status, 404, gone)
  assert.ok(!/rareui\.com|<script[^>]+src="https?:|<link[^>]+href="https?:/.test(html))
  assert.equal(workbench.upstreamCalls, 0)
})

test('企业工作台只挂载一次，离开后过期的模块加载不能恢复旧操作', async () => {
  const [app, html] = await Promise.all([source('app.js'), source('index.html')])
  assert.match(html, /id="overview-title"[^>]*>企业自媒体工作台</)
  assert.match(html, /id="creator-root"[^]*<details id="overview-collection" class="filter-more">[^]*id="overview-stats"[^]*id="overview-jobs"/)
  assert.doesNotMatch(app.slice(app.indexOf('async function poll()')), /enterCreator\(/)
  const body = app.slice(app.indexOf('let creator = null'), app.indexOf('let interactiveOps = 0'))
  const area = {}, calls = [], first = Promise.withResolvers()
  let revision = 0, loads = 0, mounted = 0
  const module = {
    mountCreator(root, host) {
      assert.equal(root, area)
      assert.equal(host.api, '/douyin-pipeline/api')
      mounted++
      return { enter: value => calls.push(value), leave: () => calls.push('left') }
    },
  }
  const scope = runInNewContext(body.replace("import('./creator.js')", 'loadModule()') + '\n;({ enterCreator, leaveCreator })', {
    state: { view: 'overview' }, ticket: () => ++revision, current: (_, n) => n === revision,
    $: () => area, API: '/douyin-pipeline/api', request() {}, navigate() {}, announce() {},
    loadModule: () => ++loads === 1 ? first.promise : Promise.resolve(module),
  })
  const stale = scope.enterCreator({ materialId: 'left-before-load' })
  scope.leaveCreator()
  const selected = { breakdownId: 'current' }
  await scope.enterCreator(selected)
  first.resolve(module)
  await stale
  scope.leaveCreator()
  await scope.enterCreator()
  assert.equal(mounted, 1)
  assert.deepEqual(calls, [selected, 'left', undefined])
})

test('有来源的创作入口保留素材、作品或拆解记录关联，原采集页继续独立刷新', async () => {
  const [app, materials, breakdown, html] = await Promise.all([
    source('app.js'), source('material-library.js'), source('video-breakdown.js'), source('index.html'),
  ])
  assert.match(app, /if \(target\.dataset\.creatorWork\) return openCreator\(\{ workId: target\.dataset\.creatorWork, title: target\.dataset\.creatorTitle \}\)/)
  assert.match(html, /id="creator-media"/)
  assert.match(materials, /onCreate\(\{ materialId: item\.download_id, tab: 'media' \}\)/)
  assert.match(breakdown, /onCreate\(\{ breakdownId: button\.dataset\.adaptBreakdown \}\)/)
  assert.match(breakdown, /if \(detailOrigin === 'overview'\) \{ showView\('overview'\)/)
  assert.match(app, /openMaterial: item => breakdowns\.openForMaterial\(item, 'ai_viral', \{ origin: 'overview' \}\)/)
  const calls = []
  const block = app.slice(app.indexOf('async function loadOverview('), app.indexOf('async function loadTasks()'))
  const load = runInNewContext(block + '\n;loadOverview', { $: () => ({ open: false }), loadHealth: () => calls.push('health') })
  await load()
  await load({ keywords: 4 })
  assert.deepEqual(calls, ['health'])
})

test('作品导入页只挂载链接表单，工作台启动时只绑定现存表单', async () => {
  const [html, app] = await Promise.all([source('index.html'), source('app.js')])
  const view = html.split('<section id="view-matrix"')[1].split('</section>')[0]
  assert.deepEqual(Array.from(view.matchAll(/<form id="([^"]+)"/g), match => match[1]), ['import-form'])
  assert.match(view, /<textarea name="links"/)
  assert.doesNotMatch(view, /刷新已入库作品|提交刷新任务/)
  assert.doesNotMatch(app, /\$\('refresh-form'\)/)
  const actions = app.split('/* ---------- 表单与页面动作 ---------- */')[1].split("$('report-form')")[0]
  const form = new EventTarget()
  form.elements = { links: { value: ' https://v.douyin.com/first/ \n\n 第二个作品 https://v.douyin.com/second/ ' } }
  const calls = []
  const queued = { jobId: 'link-job' }
  let submission
  let task
  runInNewContext(actions, {
    $: id => { assert.equal(id, 'import-form'); return form },
    withBusy: (_button, perform) => { task = perform() },
    request: async (path, options) => { calls.push([path, options.method, Array.from(options.body.links)]); return queued },
    submitted: result => { submission = result },
  })
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  await task
  assert.deepEqual(calls, [['/jobs/link-import', 'POST', ['https://v.douyin.com/first/', '第二个作品 https://v.douyin.com/second/']]])
  assert.equal(submission, queued)
  form.elements.links.value = '  \n'
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  await assert.rejects(task, /请先输入作品链接/)
  assert.equal(calls.length, 1)
})

test('工作台保留作品导入，百科只显示分页词库和批量操作', async () => {
  const html = await source('index.html')
  assert.match(html, /<small>AI助手<\/small>/)
  assert.match(html, /id="soyoung-title">医美百科词库</)
  for (const id of ['view-matrix', 'view-settings', 'soyoung-filter', 'soyoung-select-all', 'soyoung-pagination']) assert.ok(html.includes(`id="${id}"`), id)
  for (const removed of ['view-imports', 'href="#imports"', 'soyoung-parse-form', 'soyoung.com/itemk']) assert.ok(!html.includes(removed), removed)
})

test('works search mounts the packaged Explore workspace and drops the old local keyword forms', async t => {
  const workbench = await serve(t)
  const [html, app, reportView] = await Promise.all(['/', '/app.js', '/report-view.js'].map(path => fetch(workbench.origin + path).then(response => response.text())))
  assert.match(html, /id="works-title">作品搜索</)
  assert.match(html, /id="matrix-title">作品导入</)
  assert.match(html, /id="explore-panel"/)
  assert.match(html, /<option value="all" selected>全部<\/option>/)
  for (const id of ['work-search', 'search-keyword', 'search-collect', 'collect-save', 'keyword-form', 'keyword-rows', 'search-enabled', 'library-filter', 'library-rows'])
    assert.ok(!html.includes(`id="${id}"`), id)
  for (const gone of ['id="view-keywords"', 'data-view="keywords"', 'data-works-tab"', 'id="works-monitor-pane"', 'id="sync-works-data"', '监控列表', '内部素人矩阵'])
    assert.ok(!html.includes(gone), gone)
  assert.match(app, /matrix: '作品导入'/)
  assert.match(app, /source: values\.source \|\| 'all'/)
  assert.match(reportView, /internal: '作品导入'/)
  for (const text of [app, reportView]) {
    assert.ok(!text.includes('内部素人矩阵') && !text.includes('worksTab') && !text.includes('loadWorks('), 'old monitor wording or tab state')
  }
})

test('洞察首项作品列表独立查询本地作品，任务关联不改写采集搜索', async () => {
  const [html, app] = await Promise.all([source('index.html'), source('app.js')])
  const insightNav = html.split('<ul class="nav-list" aria-labelledby="nav-group-insight">')[1].split('</ul>')[0]
  assert.deepEqual([...insightNav.matchAll(/data-view="([^"]+)"/g)].map(match => match[1]), ['worklist', 'accounts', 'comments', 'reports', 'living-report'])
  const view = html.split('<section id="view-worklist"')[1].split('</section>')[0]
  for (const field of ['caption', 'keyword', 'account', 'url', 'source', 'sort', 'since', 'until']) assert.ok(view.includes(`name="${field}"`), field)
  assert.ok(view.includes('value="all" selected') && view.includes('id="worklist-pagination"'))
  assert.doesNotMatch(view, /采集此词|采集全部启用词|id="keyword-form"/)
  assert.match(app, /case 'worklist': return loadWorkResults\('worklist'\)/)
  assert.match(app, /case 'works': return douyinSession\.refresh\(\)/)
  const linkAction = app.split('if (target.dataset.jobWorks) {')[1].split("return navigate('worklist')")[0]
  assert.match(linkAction, /workPages\.worklist\.form/)
  assert.doesNotMatch(linkAction, /setSearch|loadKeywords|\/jobs\//)
})

test('洞察作品列表保留已提交的筛选，忽略过时响应并在删除末页后回到有效页', async () => {
  const app = await source('app.js')
  const controller = app.slice(app.indexOf('async function loadWorkResults('), app.indexOf('for (const [view, page] of Object.entries(workPages))'))
  const workPages = Object.fromEntries(['worklist'].map(view => [view, { scope: view, filters: {}, form: {}, total: 0, offset: 0, revision: 0 }]))
  const state = { view: 'worklist', stopped: false }
  const nodes = new Map(), pending = []
  const node = id => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id) }
  const { loadWorkResults, submitWorkFilters } = runInNewContext(controller + '\n;({ loadWorkResults, submitWorkFilters })', {
    state, workPages, workPageSize: 30, URLSearchParams, $: node, num: String,
    data: form => ({ ...form }), validateRange() {}, bindPager() {}, renderPager: () => '',
    Table: (target, value) => { target.rows = value }, workRow: row => row.aweme_id,
    rowEmpty: () => '', emptyWorkMessage: () => '', reportError: error => { throw error },
    request: url => new Promise(resolve => pending.push({ query: new URL(url, 'http://localhost').searchParams, resolve })),
  })
  workPages.worklist.form.source = 'internal'
  const list = submitWorkFilters('worklist')
  const [listRequest] = pending.splice(0)
  assert.deepEqual([listRequest.query.get('source'), listRequest.query.get('caption')], ['internal', null])
  listRequest.resolve({ works: [{ aweme_id: '1' }], total: 31 }); await list
  assert.equal(node('worklist-rows').rows, '1')
  assert.equal(node('works-rows').rows, undefined)
  workPages.worklist.offset = 30
  workPages.worklist.form.caption = '尚未提交的输入'
  const stale = loadWorkResults('worklist')
  const latest = loadWorkResults('worklist')
  const [staleRequest, lastPage] = pending.splice(0)
  assert.equal(lastPage.query.get('offset'), '30')
  assert.equal(lastPage.query.get('caption'), null)
  lastPage.resolve({ works: [], total: 30 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.length, 1)
  assert.equal(pending[0].query.get('offset'), '0')
  pending[0].resolve({ works: [{ aweme_id: '仍在库' }], total: 30 }); await latest
  staleRequest.resolve({ works: [{ aweme_id: '已被删除' }], total: 31 }); await stale
  assert.equal(node('worklist-rows').rows, '仍在库')
})

test('address fragments reach views only by exact match against a fixed table', async () => {
  const [app, html] = await Promise.all([source('app.js'), source('index.html')])
  // 解析函数依赖地址栏，单独拿出来执行：路由表和解析逻辑都是纯函数，不碰 DOM。
  const start = app.indexOf('const routes = Object.freeze(')
  const parseHash = new Function('location', `${app.slice(start, app.indexOf('function showView('))}\nreturn parseHash()`)
  // 报告片段只表达「打开一份报告」的意图，后面的内容原样留给 openReport 去清单里匹配。
  const views = { '#worklist': 'worklist', '#materials': 'materials', '#breakdowns': 'breakdowns', '': 'overview', '#overview': 'overview', '#works': 'works', '#keywords': 'works', '#report': 'reports', '#report/': 'reports', '#report/abc': 'report', '#report//': 'report', '#report/<img src=x>': 'report' }
  for (const [hash, view] of Object.entries(views)) assert.deepEqual(parseHash({ hash }), { view }, hash)
  // 不在表里的片段一律不切换：大小写、查询串、编码、对象原型上的名字都不例外。
  for (const hash of ['#Report/abc', '#works?x=1', '#%77orks', '#reportx', '#report?x=1', '#constructor', '#__proto__', '#toString']) assert.equal(parseHash({ hash }), null, hash)
  assert.deepEqual(parseHash({ hash: '#' }), { view: 'overview' })
  // 每个导航项都有路由和对应的视图容器；路由的目标也都是存在的视图容器。
  const table = [...app.match(/const routes = Object\.freeze\(\[([^\n]*)\]\)/)[1].matchAll(/\['(\w+)', '(\w+)'\]/g)].map(([, fragment, target]) => [fragment, target])
  const sections = new Set([...html.matchAll(/<section id="view-(\w+)"/g)].map(match => match[1]))
  // 路由的目标都是存在的视图容器
  for (const [fragment, target] of table) assert.ok(sections.has(target), fragment)
  // 除旧书签 #keywords 外，片段与视图同名；一个片段只指向一个视图。
  assert.deepEqual(table.filter(([fragment, target]) => fragment !== target), [['keywords', 'works']])
  assert.equal(new Set(table.map(([fragment]) => fragment)).size, table.length)
  const navViews = [...html.matchAll(/<a class="nav-link" href="#(\w+)" data-view="\1"/g)].map(match => match[1])
  assert.ok(navViews.includes('works') && navViews.includes('matrix') && !navViews.includes('report'))
  for (const view of navViews) {
    assert.ok(table.some(([fragment, target]) => fragment === view && target === view), view)
    assert.ok(html.includes(`id="${view}-title"`), view)
  }
})

test('report addresses select a snapshot only by exact match against the server list', async () => {
  assert.equal(reportHash('r1'), '#report/r1')
  assert.equal(reportHash('a/b c'), '#report/a%2Fb%20c')
  const reports = [{ id: 'r1' }, { id: 'a/b' }]
  assert.equal(matchReport(reportHash('r1'), reports), reports[0])
  assert.equal(matchReport(reportHash('a/b'), reports), reports[1])
  for (const address of ['#report/', '#report/r2', '#report/R1', '#report/r1/', '#report/' + encodeURIComponent('<img src=x>'), '#report/a%2fb', '#works', ''])
    assert.equal(matchReport(address, reports), null, address)
  assert.equal(matchReport('#report/r1', []), null)
  assert.equal(matchReport('#report/r1', undefined), null)
  // 地址栏里的内容从不成为请求目标：指向内网或其它主机的地址在清单里匹配不上，页面直接显示空状态。
  for (const address of ['#report//10.0.0.1/health', '#report/http://127.0.0.1:4770/', '#report/\\evil.example\\x', '#report/..%2F..%2Fconfig.json', '#report/?next=http://evil.example'])
    assert.equal(matchReport(address, reports), null, address)
  // 即使清单里的 id 本身长得像地址，编码后也只是固定前缀下的一个路径段，带不出协议或主机。
  const shaped = [{ id: '//evil.example/report' }, { id: 'http://10.0.0.1/' }]
  for (const report of shaped) {
    const path = `/reports/${encodeURIComponent(report.id)}`
    assert.equal(matchReport(reportHash(report.id), shaped), report)
    assert.ok(path.startsWith('/reports/') && !path.slice('/reports/'.length).includes('/') && !path.includes(':'), path)
  }
  // 打开报告时，发往接口的 id 取自清单命中的那一份；清单里没有的地址在页面内说明，不走错误横幅。
  const app = await source('app.js')
  assert.match(app, /const target = matchReport\(hash, reports\)\s+if \(!target\) \{ \$\('report-stage'\)\.innerHTML = EmptyState\(missingReportText\); return \}\s+snapshot = await request\(`\/reports\/\$\{encodeURIComponent\(target\.id\)\}`\)/)
  assert.match(app, /if \(error\.code === 'report_not_found'\) \{ \$\('report-stage'\)\.innerHTML = EmptyState\(missingReportText\); return \}/)
})

test('workbench markup keeps navigation, numeric columns and row checkboxes accessible', async () => {
  const [html, css, medStudio] = await Promise.all([source('index.html'), source('styles.css'), source('med-studio.js')])
  assert.match(html, /<html lang="zh-CN">/)
  assert.match(html, /<button[^>]*id="nav-toggle"[^>]*aria-expanded="false" aria-controls="app-nav"/)
  assert.ok(html.includes('id="nav-backdrop"') && html.includes('class="skip-link"'))
  for (const [, id] of html.matchAll(/<ul class="nav-list" aria-labelledby="([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), id)
  const tableOf = view => { const section = html.slice(html.indexOf(`<section id="view-${view}"`)); return section.slice(0, section.indexOf('</table>')) }
  // 列多的表用固定布局；纯数字列右对齐并使用等宽数字。
  for (const [view, marker] of [['tasks', 'class="col-counts num"'], ['worklist', 'class="col-metrics num"'], ['soyoung', 'table-fixed soyoung-table']])
    assert.ok(tableOf(view).includes(marker), `${view}: ${marker}`)
  assert.match(tableOf('accounts'), /<th class="num">粉丝<\/th><th class="num">作品数<\/th><th class="num">点赞 \/ 评论 \/ 分享<\/th>/)
  assert.match(css, /\.num \{ text-align: right; font-variant-numeric: tabular-nums lining-nums; \}/)
  assert.match(css, /\.check-hit \{ display: inline-flex; margin: calc\(-1 \* var\(--spacing-4\)\); padding: var\(--spacing-4\);/)
  assert.match(medStudio, /<label class="check-hit"><input type="checkbox" data-soyoung-check="\$\{esc\(item\.slug\)\}" aria-label="选择 \$\{esc\(item\.name\)\}"/)
  // 表格比卡片宽时在卡片内滚动，操作列吸附在右缘；容器窄于 560px 时取消吸附。
  assert.match(css, /\.table-wrap \{ overflow-x: auto; \}/)
  assert.match(css, /\.table-fixed \{ table-layout: fixed; \}/)
  assert.match(css, /\.table-wrap \{ container-type: inline-size; \}/)
  assert.match(css, /@container \(width < 560px\) \{\s+[^\n]* \{ position: static; box-shadow: none; \}/)
  // 宽于 1260px 侧栏常驻，否则是抽屉：收起时整块不可见，不参与 Tab 顺序。
  assert.match(css, /@media \(max-width: 1260px\) \{[\s\S]*?\.app-nav \{[\s\S]*?visibility: hidden;[\s\S]*?\.nav-toggle \{ display: inline-flex; \}\s+\}/)
  // 每页最多一个实心主按钮；破坏性操作只用红色描边，不与实心主按钮叠加。
  // 只统计 view 区段内部：页面之后的弹窗有自己的按钮，不算进任何一页。
  for (const section of html.split('<section id="view-').slice(1)) {
    const view = section.slice(0, section.indexOf('"'))
    const body = section.slice(0, section.indexOf('</section>'))
    assert.ok((body.match(/class="button primary"/g) || []).length <= 1, view)
  }
  assert.ok(html.includes('class="button primary"') && html.includes('class="button danger"'))
  assert.ok(!/class="[^"]*\bprimary\b[^"]*\bdanger\b|class="[^"]*\bdanger\b[^"]*\bprimary\b/.test(html))
  // 图标只用内联 SVG，一律对辅助技术隐藏，由文字或 aria-label 提供名称；不使用 emoji。
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  const icons = html.match(/<svg class="icon"/g) || []
  assert.ok(icons.length >= 20)
  assert.equal((html.match(/<svg class="icon" aria-hidden="true">/g) || []).length, icons.length)
  for (const text of [html, medStudio, await source('app.js')]) {
    assert.ok(!new RegExp(emoji.source, 'u').test(text))
    assert.equal((text.match(/<svg class="icon" aria-hidden="true">/g) || []).length, (text.match(/<svg class="icon"/g) || []).length)
  }
})

test('shared business components communicate unknown values and Chinese completeness states', () => {
  const unknown = StatCard({ value: null, label: '收藏', description: '未知' })
  assert.match(unknown, /未获取/); assert.ok(!unknown.includes('data-metric='))
  assert.match(StatCard({ value: 0, label: '作品', description: '' }), /data-metric="0"/)
  assert.match(Badge('interrupted'), /已中断/)
  assert.match(Badge('disabled'), /已停用/)
  assert.match(Badge('resolved'), /已识别链接/)
  assert.equal(TaskItemLabel({ item_key: 'input:0', work_id: '12345' }), '链接解析 · 第 1 条')
  assert.equal(TaskItemLabel({ item_key: 'work:12345', work_id: '12345' }), '作品采集结果')
  assert.match(Reason('verification_required'), /人工验证/)
  assert.match(Reason('comments_page_budget'), /页数或数量上限/)
  assert.match(explainCode('reply_targets_budget_exhausted'), /回复尚未展开/)
  assert.ok(!EmptyState('<img src=x>', { columns: 4 }).includes('<img'))
  assert.ok(!StatCard({ value: 12, label: '<svg onload=alert(1)>', description: '' }).includes('<svg'))
})

test('online and offline renderers share snapshot metrics and explain quality flags without AI labels', async () => {
  const live = renderReport(snapshot)
  const offline = await buildReportHtml(snapshot)
  assert.match(renderReport({ ...snapshot, filters: { ...snapshot.filters, source: 'internal' } }), /作品导入/)
  assert.match(live, /累计点赞量/)
  assert.match(live, /data-count="120"/)
  assert.match(live, /已知 0 \/ 2/)
  assert.match(live, /达到本轮采集页数或数量上限/)
  assert.match(offline, /"likes":\{"value":120,"knownWorks":1,"totalWorks":2\}/)
  // 离线报告是一份自包含的单文件：脚本和样式内嵌，不引用工作台的任何资源，也不联网。
  for (const text of [live, offline]) assert.ok(!/rareui\.com|\/generated\//.test(text))
  assert.ok(!/<script[^>]+src=|<link[^>]+href="(?!data:)/.test(offline))
  assert.match(offline, /connect-src 'none'/)
})


test('invalid dates cannot inject HTML into any list or comment card', () => {
  const attack = '<button data-jump="matrix">injected</button>'
  assert.equal(formatTimestamp(attack), '时间无效')
  assert.equal(formatTimestamp('not a date'), '时间无效')
  assert.equal(formatTimestamp(null), '时间未知')
  assert.equal(formatTimestamp({ value: attack }), '时间无效')
  assert.match(formatTimestamp('2026-11-18T00:00:00Z'), /2026/)
  const card = CommentCard({ cid: 'c1', content: '正常评论', published_at: attack })
  assert.ok(!card.includes('<button'))
  assert.match(card, /时间无效/)
})

test('comments distinguish root thread from different actual reply targets and escape both', () => {
  const common = { cid: 'reply1', parent_cid: 'root1', root_comment_id: 'root1', content: '回复', published_at: '2026-11-18T00:00:00Z' }
  const first = CommentCard({ ...common, reply_to_comment_id: 'target-a', reply_to_name: '用户甲' }, new Set(['root1']))
  const second = CommentCard({ ...common, cid: 'reply2', reply_to_comment_id: 'target-b', reply_to_name: '用户乙' }, new Set(['root1']))
  assert.match(first, /所属评论线程：root1/); assert.match(second, /所属评论线程：root1/)
  assert.match(first, /实际回复对象：名称：用户甲 · 评论 ID：target-a/)
  assert.match(second, /实际回复对象：名称：用户乙 · 评论 ID：target-b/)
  assert.match(CommentCard({ cid: 'r3', reply_to_name: '仅知名称' }), /实际回复对象：名称：仅知名称/)
  const missing = CommentCard(common)
  assert.match(missing, /未获取，不能推断为线程首评/)
  assert.match(missing, /一级评论未采到/)
  const malicious = CommentCard({ ...common, root_comment_id: '<img src=x>', reply_to_name: '<script>alert(1)</script>', reply_to_comment_id: '<button data-jump="matrix">' })
  assert.ok(!malicious.includes('<img')); assert.ok(!malicious.includes('<script')); assert.ok(!malicious.includes('<button'))
  assert.match(malicious, /&lt;script&gt;/)
})

test('exchange mapping renders untrusted labels as text and restricts metric column types', () => {
  const html = mappingOptions([{ key: 'fld" onclick="bad', label: '<script>bad</script>' }])
  assert.ok(!html.includes('<script>')); assert.ok(!html.includes('value="fld" onclick='))
  assert.equal(writebackFieldAllowed('aweme_id', { type: 2 }), false)
  assert.equal(writebackFieldAllowed('aweme_id', { type: 1 }), true)
  assert.equal(writebackFieldAllowed('url', { type: 15 }), true)
  assert.equal(writebackFieldAllowed('share_count', { type: 1 }), false)
  assert.equal(statusLabel('uncertain'), '结果待核对')
})

test('评论导出链接带真实 .csv 文件名，导出取全部筛选结果，页面没有内联脚本或样式', async t => {
  const workbench = await serve(t)
  const [html, exchange] = await Promise.all([source('index.html'), source('exchange.js')])
  // 下载链接自带文件名：download 属性会覆盖响应头里的文件名，值必须是 .csv，否则用户拿到的是没有扩展名的文件。
  const link = html.match(/<a id="comments-export"[^>]*>/)
  assert.ok(link, '评论导出链接存在')
  const fileName = link[0].match(/download="([^"]*)"/)
  assert.ok(fileName, '评论导出链接带 download 属性')
  assert.ok(fileName[1].endsWith('.csv'), fileName[1])
  // 文案、class、id 不变。
  assert.match(html, /<a id="comments-export" class="button" download="[^"]+\.csv">导出筛选结果 CSV<\/a>/)
  // 文件名与管道侧 comments-full-<date>.csv 一致；日期取 Asia/Shanghai 当天，不是 UTC（东八区凌晨跨日）。
  assert.equal(commentsExportFileName(new Date('2026-12-05T04:00:00Z')), 'comments-full-2026-12-05.csv')
  assert.equal(commentsExportFileName(new Date('2026-12-04T16:30:00Z')), 'comments-full-2026-12-05.csv')
  assert.equal(commentsExportFileName(new Date('2026-12-04T15:59:00Z')), 'comments-full-2026-12-04.csv')
  assert.match(commentsExportFileName(), /^comments-full-\d{4}-\d{2}-\d{2}\.csv$/)
  // 导出链接只带筛选条件，不带分页参数：导出的是全部筛选结果，不是当前这一页。
  assert.equal(commentsExportUrl({ q: '医美', limit: '100', offset: '200' }), '/douyin-pipeline/api/comments?q=%E5%8C%BB%E7%BE%8E&format=fullcsv')
  assert.equal(commentsExportUrl({}), '/douyin-pipeline/api/comments?format=fullcsv')
  // href 与 download 在同一处同步更新：筛选变化后文件名与内容不会脱节。
  const href = exchange.indexOf('exportLink.href = commentsExportUrl(params)')
  const download = exchange.indexOf('exportLink.download = commentsExportFileName()')
  assert.ok(href > 0 && download > href && download - href < 200, 'href 与 download 一起设置')
  // 页面没有内联脚本、内联样式或事件处理属性（CSP 是 script-src 'self'; style-src 'self'）。
  const body = await (await fetch(`${workbench.origin}/`)).text()
  assert.ok(!/<style\b|<script(?![^>]*\ssrc=)|\son[a-z]+=/i.test(body), '页面没有内联样式、内联脚本或事件处理属性')
  assert.ok(!/\sstyle=|\son[a-z]+=/i.test(link[0]), '导出链接自身没有内联样式或事件处理属性')
})

test('dynamic Field enhancement keeps unique IDs and each label points to its own control', () => {
  const controls = []
  const doc = { getElementById: id => controls.find(control => control.id === id) || null }
  const make = () => { const control = { id: '', ownerDocument: doc, classList: { add() {} } }; controls.push(control); return { control, label: { querySelector: () => control, classList: { add() {} } } } }
  const first = make(), second = make(), third = make()
  Field(first.label); Field(second.label); Field(third.label)
  assert.equal(new Set(controls.map(control => control.id)).size, 3)
  for (const item of [first, second, third]) assert.equal(doc.getElementById(item.label.htmlFor), item.control)
  const stable = first.control.id; Field(first.label); assert.equal(first.control.id, stable)
})

test('async button completion preserves last-page disabled state instead of enabling page 3 of 2', () => {
  const button = { disabled: false, setAttribute() {}, removeAttribute() {} }
  const finish = beginBusy(button)
  assert.equal(button.disabled, true)
  assert.equal(beginBusy(button), null)
  setDisabled(button, 30 + 30 >= 31)
  finish()
  assert.equal(button.disabled, true)
  assert.equal(beginBusy(button), null)
  setDisabled(button, false)
  const again = beginBusy(button); setDisabled(button, false); again()
  assert.equal(button.disabled, false)
})

test('committed imports keep deletion status distinct from unsubmitted previews', () => {
  assert.equal(importStatusLabel({ status: 'committed', jobDeleted: true, deletedJobId: 'job-old' }), '任务已删除（已采数据保留）')
  assert.equal(importStatusLabel({ status: 'committed' }), '已提交采集')
  assert.equal(importStatusLabel({ status: 'preview' }), '待提交')
})

test('连不上管道的报错横幅在管道恢复在线后自动撤掉，其他报错仍只由用户关闭', async () => {
  const app = await source('app.js')
  // 只有「连不上管道」这一类报错会被自动撤掉：后端停止后重启、崩溃后自动拉起之后，
  // 横幅不该还在说连不上，和旁边的「管道在线」互相矛盾。
  assert.match(app, /state\.errorOffline = error\.code === 'pipeline_unreachable' \|\| error\.code === 'network'/)
  assert.match(app, /if \(online && state\.errorOffline\) \{ state\.errorOffline = false; \$\('error-banner'\)\.hidden = true \}/)
  // 隐藏入口只有两个：恢复在线时的撤掉，和用户点的关闭按钮。别的报错不会被误撤。
  assert.equal((app.match(/\$\('error-banner'\)\.hidden = true/g) || []).length, 2)
})

test('写请求头优先用桌面壳下发的启动令牌，无桥时回落静态标记', async () => {
  const app = await source('app.js')
  // 桥在同源父窗口上（插件 iframe 没有 preload，build 6 打包实测）；先本窗口后 parent，跨源取父会抛错被吞掉。
  assert.match(app, /return window\.dshDesktop \?\? window\.parent\?\.dshDesktop \?\? null \} catch \{ return null \}/)
  // 令牌经 preload 桥异步取一次；取不到（独立部署/旧包）保持静态标记。
  assert.match(app, /hostBridge\?\.workbenchWriteToken\?\.\(\)/)
  assert.match(app, /if \(typeof token === 'string' && token\) writeHeaderValue = token/)
  // 所有写请求统一走同一个头变量，页面里不允许再有写死的标记。
  assert.match(app, /'X-Douyin-Request': writeHeaderValue/)
  assert.equal((app.match(/'X-Douyin-Request':/g) || []).length, 1)
})

test('管道在线时区分采集器离线、托管连接、启动与已连接，关闭托管不妨碍本地创作', async () => {
  const app = await source('app.js')
  const block = app.slice(app.indexOf('function setBadge('), app.indexOf('async function loadHealth('))
  const elements = {}
  const $ = id => elements[id] ??= { removeAttribute(key) { delete this[key] } }
  const render = runInNewContext(block + '\n;renderHealth', {
    $, state: {}, MIN_API_VERSION: 6, document: { querySelector: () => null },
  })
  const badge = $('health-badge')
  for (const [mode, healthy, label] of [
    ['disabled', false, '采集器离线'], ['external', false, '采集器离线'],
    ['starting', false, '采集器启动中'], ['managed', false, '采集器连接中'],
    ['not_configured', false, '未连采集器'], ['failed', false, '采集器启动失败'],
    ['disabled', true, '在线'], ['external', true, '在线'],
  ]) {
    render({ ok: true, apiVersion: 6, collectorDetail: { mode, healthy, restarts: 2 } })
    assert.equal(badge.textContent, label)
    assert.match(badge.title, /管道在线/)
    assert.doesNotMatch(badge.title, /重启中/)
    if (!healthy) assert.match(badge.title, /仍可在本机创作/)
    if (mode === 'disabled' && !healthy) assert.match(badge.title, /自动托管已关闭/)
  }
  render(null)
  assert.equal(badge.textContent, '离线')
  assert.doesNotMatch(badge.title, /仍可在本机创作/)
})

test('采集后端启停入口只在有 preload 桥时出现，停止走确认弹窗', async () => {
  const app = await source('app.js')
  const html = await source('index.html')
  // 无桥（独立部署）时控制区完全不渲染；只读桥（无 stop/setEnabled 方法）时隐藏操作按钮不抛错。
  assert.match(app, /const backendBridge = hostBridge\?\.backend \?\? null/)
  assert.match(app, /const canControlBackend = typeof backendBridge\?\.stop === 'function' && typeof backendBridge\?\.setEnabled === 'function'/)
  assert.match(app, /if \(!backendBridge\) return/)
  assert.match(app, /\$\('backend-stop'\)\.hidden = !canControlBackend \|\| !enabled/)
  assert.match(app, /\$\('backend-start'\)\.hidden = !canControlBackend \|\| enabled/)
  // 停止走共用确认弹窗（停止＝停止并停用，重启应用不自动拉起），启动必须是 setEnabled(true)——
  // 停用状态下 start() 会空转。
  assert.match(app, /if \(canControlBackend\)/)
  assert.match(app, /title: '停止采集后端\？', action: '确认停止'/)
  assert.match(app, /await backendBridge\.stop\(\)/)
  assert.match(app, /await backendBridge\.setEnabled\(true\)/)
  // 未配置采集器时应明确提示，不误报为重启中。
  assert.match(app, /detail\?\.mode === 'not_configured'/)
  assert.match(app, /未配置采集器/)
  assert.match(app, /未连采集器/)
  // 轮询与手动刷新都带出后端状态，顶栏结构默认隐藏。
  assert.match(app, /const reload = async \(\) => \{ void douyinSession\.refresh\(\); await loadBackendControls\(\); await loadHealth\(\); await loadView\(\) \}/)
  assert.match(app, /await loadBackendControls\(\); await loadHealth\(\)/)
  assert.match(html, /id="backend-controls"[^>]*hidden/)
  assert.match(html, /id="backend-state-badge"/)
  assert.match(html, /id="backend-stop"/)
  assert.match(html, /id="backend-start"/)
})

test('任务页、处理中拆解与登录等待时 3 秒轮询、其他视图 10 秒，跑完一轮再排下一次', async () => {
  const app = await source('app.js')
  // 任务页看的是进行中的任务：暂停/恢复的过渡状态最多 3 秒可见，其他视图维持 10 秒省电。
  assert.match(app, /state\.view === 'tasks' \|\| \(state\.view === 'breakdowns' && breakdowns\.isActive\(\)\) \|\| douyinSession\.isPending\(\) \? 3_000 : 10_000/)
  // 自排程（跑完再排，不叠加）：页面隐藏时由 poll 自身的守卫短路。
  assert.match(app, /void poll\(\)\.finally\(schedulePoll\)/)
  assert.match(app, /clearTimeout\(timer\)/)
  assert.doesNotMatch(app, /setInterval\(poll/)
})

test('失败任务的同一条提示只渲染一次', async () => {
  const app = await source('app.js')
  // 不完整标记与错误码常落到同一条兜底文案（数据状态需要核对）：先收集再去重。
  assert.match(app, /const notes = job => \{/)
  assert.match(app, /const list = \[\.\.\.flagList\(job\.incomplete_flags\)\.map\(Reason\)\]/)
  assert.match(app, /\[\.\.\.new Set\(list\)\]\.map/)
  // 旧的两段式内联渲染不应残留在完整表格行里。
  assert.doesNotMatch(app, /flagList\(job\.incomplete_flags\)\.map\(flag => `<small>\$\{Reason/)
})

test('提示条 10 秒自动消失，主容器不再把横幅行拉伸到半屏', async () => {
  const app = await source('app.js')
  const css = await source('styles.css')
  // announce 重置计时；手动关闭同样清掉，之后的新提示仍有完整的 10 秒。
  assert.match(app, /clearTimeout\(noticeTimer\)/)
  assert.match(app, /noticeTimer = setTimeout\(\(\) => \{ \$\('notice'\)\.hidden = true \}, 10_000\)/)
  assert.match(app, /\$\('close-notice'\)\.addEventListener\('click', \(\) => \{ \$\('notice'\)\.hidden = true; clearTimeout\(noticeTimer\) \}\)/)
  // .app-main 是 flex:1 占满全高的 grid：默认 align-content:stretch 会把可见横幅行拉到半屏
  // （2026-12-07 用户截图实测），必须显式 start。
  assert.match(css, /\.app-main \{[^}]*align-content: start/)
})



test('作品下载后归入素材库：作品行显示归入状态，归入后按钮变「在素材库」', async () => {
  const app = await source('app.js')
  const block = app.slice(app.indexOf('// 作品 → 素材库的归入状态'), app.indexOf('function emptyWorkMessage('))
  assert.ok(block.includes('DOWNLOAD_STATE'), '归入状态表已随包')
  const scope = runInNewContext(block + '\n({ downloadStateTag, workRow })', {
    esc: escapeHtml,
    time: () => '2026-12-07 00:00:00',
    num: value => String(value ?? '未获取'),
    safeWorkUrl: url => url,
    sourceName: () => '来源未知',
  })
  assert.match(scope.downloadStateTag({ download: { status: 'queued' } }), /class="tag tag-info">素材排队中</)
  assert.match(scope.downloadStateTag({ download: { status: 'running' } }), /素材下载中/)
  assert.match(scope.downloadStateTag({ download: { status: 'completed', file_path: '/tmp/a.mp4' } }), /class="tag tag-ok">已归入素材库</)
  assert.match(scope.downloadStateTag({ download: { status: 'completed', file_path: null } }), /class="tag tag-bad">素材文件缺失</)
  assert.match(scope.downloadStateTag({ download: { status: 'completed', file_path: '/tmp/a.mp4', available: false } }), /class="tag tag-bad">素材文件缺失</)
  assert.match(scope.downloadStateTag({ download: { status: 'failed' } }), /class="tag tag-bad">素材下载失败</)
  assert.equal(scope.downloadStateTag({}), '')
  const filed = scope.workRow({ aweme_id: '123', caption: '标题', keywords: ['医美'], download: { status: 'completed', file_path: '/tmp/a.mp4' } }, 'worklist')
  assert.match(filed, /已归入素材库/)
  assert.match(filed, /data-creator-work="123" data-creator-title="标题"/)
  const untrusted = scope.workRow({ aweme_id: '123', caption: '"<img onerror="unsafe">' }, 'worklist')
  assert.doesNotMatch(untrusted, /<img/)
  assert.match(untrusted, /data-creator-title="&quot;&lt;img/)
  assert.match(filed, /data-material-focus="123"/)
  assert.doesNotMatch(filed, /data-download-work/)
  const pending = scope.workRow({ aweme_id: '456', keywords: [] }, 'worklist')
  assert.match(pending, /data-download-work="456"/)
  assert.doesNotMatch(pending, /data-material-focus/)
  const lost = scope.workRow({ aweme_id: '789', keywords: [], download: { status: 'completed', file_path: '/tmp/b.mp4', available: false } }, 'worklist')
  assert.match(lost, /素材文件缺失/)
  assert.match(lost, /data-download-work="789"/)
  assert.doesNotMatch(lost, /data-material-focus/)
})

test('素材库按作品 ID 聚焦：筛选词写回搜索框并定位到那条素材', async () => {
  const ids = ['material-items', 'material-pager', 'material-filters', 'material-detail-dialog', 'material-download-dialog',
    'view-materials', 'material-add', 'material-download-close', 'material-detail-close', 'material-download-form',
    'material-download-error', 'material-detail', 'material-count']
  const elements = new Map()
  for (const id of ids) {
    elements.set(id, {
      id, innerHTML: '', textContent: '', value: '', hidden: true, open: false,
      addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null,
      querySelector: () => null, querySelectorAll: () => [], replaceChildren() {}, reset() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0 }),
      closest: () => null, focus() {},
    })
  }
  const filters = elements.get('material-filters')
  filters.elements = { q: { value: '' }, kind: { value: 'image' }, status: { value: 'completed' } }
  const previous = globalThis.document
  globalThis.document = { getElementById: id => elements.get(id) ?? null, activeElement: null }
  try {
    const calls = []
    const library = createMaterialLibrary({
      request: async path => { calls.push(path); return { total: 1, items: [{ download_id: 'd1', work_id: '7349107860237864201', file_name: '7349107860237864201-抖音视频.mp4', title: '归入的视频', kind: 'video', status: 'completed', available: true, bytes: 10, created_at: '2026-12-07T00:00:00.000Z' }] } },
      withBusy: (_button, perform) => perform(),
      announce() {}, reportError() {}, openConfirm() {}, api: '/douyin-pipeline/api',
    })
    await library.focusWork('7349107860237864201')
    assert.equal(filters.elements.q.value, '7349107860237864201')
    assert.equal(filters.elements.kind.value, 'all')
    assert.equal(filters.elements.status.value, 'all')
    assert.deepEqual(calls, ['/materials?q=7349107860237864201&offset=0&limit=24'])
    assert.match(elements.get('material-items').innerHTML, /归入的视频/)
    assert.match(elements.get('material-items').innerHTML, /<video /)
    assert.match(elements.get('material-items').innerHTML, /class="material-tile"/)
    assert.match(elements.get('material-items').innerHTML, /class="material-cover"/)
    assert.match(elements.get('material-items').innerHTML, /class="material-hover-overlay"/)
  } finally {
    globalThis.document = previous
  }
})

test('素材库按采集器观看历史布局与列表视图切换实现，持续报告放入洞察菜单且无内联样式', async () => {
  const [html, appJs, materialJs, livingHostJs, creativeCss] = await Promise.all([
    source('index.html'), source('app.js'), source('material-library.js'), source('living-report-host.js'), source('creative.css'),
  ])
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  for (const content of [html, appJs, materialJs, livingHostJs]) {
    assert.ok(!emoji.test(content), '页面脚本与模板不得包含 Emoji')
    assert.ok(!/\sstyle="/i.test(content), '页面脚本与模板不得输出内联 style 属性')
  }
  assert.match(html, /id="material-kind-tabs"/)
  assert.match(html, /class="material-layout-switch"/)
  assert.match(html, /aria-labelledby="nav-group-insight"[\s\S]*href="#living-report"[^>]*data-view="living-report"[^>]*>[\s\S]*持续报告/)
  assert.match(html, /id="view-living-report"/)
  assert.match(appJs, /'living-report': '持续报告'/)
  assert.match(appJs, /'living-report': '洞察'/)
  assert.match(appJs, /\['living-report', 'living-report'\]/)
  assert.match(materialJs, /materialRow\(/)
  assert.match(materialJs, /materialTile\(/)
  assert.match(creativeCss, /\.material-cover\b/)
  assert.match(creativeCss, /\.material-row-wrap\b/)
})

test('工作台 6 步 SOP、SVG 节奏条与多标杆界面不含 Emoji 或内联样式', async () => {
  const [html, studioJs, boardJs, cloneJs, creativeCss] = await Promise.all([
    source('index.html'), source('studio-workflow.js'), source('breakdown-storyboard.js'), source('clone-plan.js'), source('creative.css'),
  ])
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  for (const content of [html, studioJs, boardJs, cloneJs]) {
    assert.ok(!emoji.test(content), '新增视图不得包含 Emoji')
    assert.ok(!/\sstyle="/i.test(content), '新增视图不得输出内联 style 属性')
  }
  assert.match(html, /class="sop-rail"/)
  assert.match(html, /data-studio-panel="benchmark"/)
  assert.match(html, /id="benchmark-tray"/)
  assert.match(studioJs, /renderBenchmarkDetail|benchmark_compare/)
  assert.match(boardJs, /renderCutRhythmBar/)
  assert.match(creativeCss, /\.sop-rail/)
})

test('右上角仅展示精简状态徽标，抖音授权在当前工作台弹窗完成且无跳转按钮', async () => {
  const [html, appJs, sessionJs, stylesCss] = await Promise.all([
    source('index.html'), source('app.js'), source('douyin-session.js'), source('styles.css'),
  ])
  // 精简状态徽标：仅 #health-badge 可见且展示简短状态词，详细状态写入 title；#collector-badge 与 #backend-state-badge 默认 hidden
  assert.match(html, /id="health-badge"[^>]*>检查中</)
  assert.match(html, /id="collector-badge"[^>]*hidden/)
  assert.match(html, /id="backend-state-badge"[^>]*hidden/)
  assert.match(appJs, /function renderHeaderStatus\(\)/)
  assert.match(appJs, /badge = \['ok', '在线'\]/)
  assert.match(appJs, /setBadge\(\$\('health-badge'\), badge\[0\], badge\[1\], details\.join\('\\n'\)\)/)

  // 工作台弹窗内完成抖音授权并同步到采集助手，去掉跳转外部账号管理的按钮
  assert.doesNotMatch(html, /douyin-session-manage/)
  assert.doesNotMatch(sessionJs, /\/douyin\/session\/open/)
  assert.match(html, /id="douyin-session-stage"/)
  assert.match(sessionJs, /\/douyin\/session\/sources/)
  assert.match(sessionJs, /\/douyin\/session\/connect/)
  assert.match(sessionJs, /\/douyin\/session\/qrcode/)
  assert.match(sessionJs, /\/douyin\/session\/verification/)
  assert.match(sessionJs, /\/douyin\/session\/confirm/)
  assert.match(sessionJs, /\/douyin\/session\/cancel/)
  assert.match(sessionJs, /\/douyin\/session\/activate/)
  assert.match(stylesCss, /\.douyin-session-dialog\b/)
  assert.match(stylesCss, /\.douyin-qr-box\b/)

  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  assert.ok(!emoji.test(sessionJs), 'douyin-session.js 不得包含 Emoji')
  assert.ok(!/\sstyle="/i.test(sessionJs), 'douyin-session.js 不得输出内联 style 属性')
})

test('管理设置仅展示外层 DSH 全局模型状态并移除本地 LLM 表单与保存字段', async () => {
  const settingsJs = await source('settings.js')
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  assert.ok(!emoji.test(settingsJs), 'settings.js 不得包含 Emoji')
  assert.ok(!/\sstyle="/i.test(settingsJs), 'settings.js 不得输出内联 style 属性')
  for (const removed of ['name="baseUrl"', 'name="apiKey"', 'name="model"', 'name="enabled"', 'removeKey', 'patch.llm']) {
    assert.ok(!settingsJs.includes(removed), `settings.js 不应保留本地 LLM 配置项：${removed}`)
  }
  const required = ['settings-llm-badge', 'settings-llm-model', 'settings-llm-vision', 'DSH 全局配置']
  for (const token of required) {
    assert.ok(settingsJs.includes(token), `settings.js 缺少全局模型展示元素：${token}`)
  }
})

test('素材库搜索框样式隔离、爆款拆解分页与详情页双手段区分、全站进度反馈且无 Emoji/内联样式', async () => {
  const [html, appJs, materialJs, breakdownJs, studioJs, cloneJs, analysisJs, componentsJs, stylesCss, creativeCss] = await Promise.all([
    source('index.html'), source('app.js'), source('material-library.js'), source('video-breakdown.js'),
    source('studio-workflow.js'), source('clone-plan.js'), source('work-analysis.js'), source('components.js'),
    source('styles.css'), source('creative.css'),
  ])
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u
  for (const content of [html, appJs, materialJs, breakdownJs, studioJs, cloneJs, analysisJs, componentsJs]) {
    assert.ok(!emoji.test(content), '脚本与模板不得包含 Emoji')
    assert.ok(!/\sstyle="/i.test(content), '脚本与模板不得输出内联 style 属性')
  }

  // 1. 素材库搜索框规则高优先级隔离，防止 styles.css 表单全局规则导致重叠
  assert.match(creativeCss, /#view-materials #material-filters label\.material-search-box\s*\{/)
  assert.match(creativeCss, /#view-materials #material-filters \.material-search-box input\[type="search"\]\s*\{/)

  // 2. 爆款拆解列表分页 + 详情页双阶段隔离 + 手段区分文案
  assert.match(html, /id="breakdown-list-stage"/)
  assert.match(html, /id="breakdown-list-pager"/)
  assert.match(html, /id="breakdown-detail-stage"/)
  assert.match(html, /id="breakdown-method-tabs"/)
  assert.match(html, /id="breakdown-detail-tabs"/)
  assert.match(html, /id="breakdown-hook-form"/)
  assert.match(breakdownJs, /openForMaterial\(/)
  assert.match(breakdownJs, /openForWork\(/)
  assert.match(breakdownJs, /AI 爆款拆解/)
  assert.match(breakdownJs, /Hook 拆解/)

  // 3. 作品列表与作品搜索同时提供 AI 爆款拆解入口，并路由到爆款拆解详情页
  assert.match(appJs, /data-viral-work=/)
  assert.match(appJs, /data-hook-work=/)
  assert.match(appJs, /breakdowns\.openForWork\(/)
  assert.match(appJs, /onAnalyze:\s*item\s*=>\s*breakdowns\.openForExploreVideo\(item,\s*'ai_viral'\)/)
  assert.match(breakdownJs, /openForExploreVideo\(/)
  assert.match(breakdownJs, /works:\s*'返回作品搜索'/)
  assert.match(breakdownJs, /detailOrigin === 'works'/)

  const [exploreHostJs, exploreBundleJs] = await Promise.all([
    source('explore-host.js'), source('explore/explore.js'),
  ])
  assert.ok(!emoji.test(exploreHostJs), 'explore-host.js 不得包含 Emoji')
  assert.ok(!/\sstyle="/i.test(exploreHostJs), 'explore-host.js 不得输出内联 style 属性')
  assert.match(exploreHostJs, /analyzeRecord:/)
  assert.match(exploreBundleJs, /analyzeRecord/)

  // 4. 全站超长/点击进度条与 LoadingState 过渡动画
  assert.match(html, /id="global-progress"/)
  assert.match(stylesCss, /\.global-progress-bar/)
  assert.match(stylesCss, /\[aria-busy="true"\]::before/)
  assert.match(stylesCss, /\.loading-panel/)
  assert.match(componentsJs, /export function LoadingState/)
  assert.match(cloneJs, /LoadingState\(/)
  assert.match(analysisJs, /LoadingState\(/)
  assert.match(studioJs, /LoadingState\(/)
})
