import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TOOLS } from '../lib/tools.js'
import { api, pluginConfig, requestPipeline } from '../lib/pipeline.js'
import { snapshot } from './fixture.mjs'
const byName = Object.fromEntries(TOOLS.map(tool => [tool.name, tool]))

async function fakeFetch(t, implementation) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => { calls.push({ url: String(url), options }); return implementation ? implementation(url, options) : new Response('{}', { status: 200 }) }
  t.after(() => { globalThis.fetch = original })
  return calls
}
function environment(t, key, value) {
  const original = process.env[key]
  if (value === undefined) delete process.env[key]; else process.env[key] = value
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
}

test('invalid tool inputs stop before any network operation', async t => {
  const calls = await fakeFetch(t)
  const cases = [
    ['douyin_keyword_add', {}], ['douyin_keyword_remove', { id: 3 }],
    ['douyin_keyword_update', { id: '1' }], ['douyin_keyword_remove', { id: '../works' }],
    ['douyin_comments', { id: '1/../../health' }], ['douyin_report', { id: 'http://evil' }],
    ['douyin_refresh', { scope: 'weibo' }], ['douyin_works', { source: 'internal', injected: true }],
    ['douyin_bitable_sync', { direction: 'push-everything' }], ['douyin_keyword_add', { word: null }],
  ]
  for (const [name, args] of cases) await assert.rejects(() => byName[name].execute(args))
  assert.equal(calls.length, 0)
})

test('keyword update sends exact PATCH payload and keyword list includes actionable IDs', async t => {
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const calls = await fakeFetch(t, () => new Response(JSON.stringify({ keywords: [{ id: 7, word: '面部提升', enabled: 1, origin: 'local' }] })))
  await byName.douyin_keyword_update.execute({ id: '7', word: '面提', enabled: false })
  assert.equal(calls[0].options.method, 'PATCH')
  assert.equal(calls[0].url, 'http://127.0.0.1:4770/keywords/7')
  assert.deepEqual(JSON.parse(calls[0].options.body), { word: '面提', enabled: false })
  assert.match((await byName.douyin_keywords.execute({})).output, /#7/)
})

test('optional token is added by shared request layer and not returned in outputs', async t => {
  environment(t, 'PIPELINE_API_TOKEN', 'test-only-secret')
  environment(t, 'PIPELINE_BASE_URL', 'http://localhost:4770')
  const calls = await fakeFetch(t, () => new Response('{"ok":true}'))
  const result = await api('GET', '/health')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-only-secret')
  assert.equal(calls[0].options.redirect, 'error')
  assert.ok(!JSON.stringify(result).includes('secret'))
})

test('pipeline URL cannot point at arbitrary network origins or embed credentials', async t => {
  const calls = await fakeFetch(t)
  for (const value of ['https://evil.example', 'http://127.0.0.1:4770/path', 'http://token@localhost:4770', 'http://localhost:4770?q=x']) {
    environment(t, 'PIPELINE_BASE_URL', value)
    assert.throws(() => pluginConfig(), /本机 HTTP/)
  }
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  await assert.rejects(() => requestPipeline('GET', '//evil.example/x'), /无效/)
  await assert.rejects(() => requestPipeline('GET', '/\\evil.example/x'), /无效/)
  assert.equal(calls.length, 0)
})

test('job tool returns failed/blocked result honestly and retains full job ID', async t => {
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const id = '12345678-1234-1234-1234-123456789012'
  const calls = await fakeFetch(t, url => new Response(JSON.stringify(String(url).includes('keyword-search')
    ? { queued: true, jobs: [{ jobId: id, word: '面提' }] }
    : { job_id: id, type: 'keyword_search', target: '面提', status: 'blocked', error_code: 'verification_required' })))
  const result = await byName.douyin_search.execute({ keyword: '面提' })
  assert.equal(result.ok, false)
  assert.match(result.output, new RegExp(id))
  assert.match(result.output, /verification_required/)
  assert.equal(calls.length, 2)
})

test('resume and synchronization use JSON request bodies', async t => {
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const calls = await fakeFetch(t)
  await byName.douyin_resume.execute({})
  await byName.douyin_bitable_sync.execute({ direction: 'pull-keywords' })
  for (const call of calls) { assert.equal(call.options.method, 'POST'); assert.equal(call.options.body, '{}'); assert.equal(call.options.headers['Content-Type'], 'application/json') }
})

test('CSV and report tools use shared authentication and create unique files only in configured directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-plugin-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  environment(t, 'PIPELINE_EXPORT_DIR', dir)
  environment(t, 'PIPELINE_API_TOKEN', 'test-token')
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const calls = await fakeFetch(t, url => new Response(String(url).includes('/reports/') ? JSON.stringify(snapshot) : '\ufeff作品,评论\r\n1,原文', { headers: { 'Content-Type': String(url).includes('/reports/') ? 'application/json' : 'text/csv' } }))
  const a = await byName.douyin_works.execute({ source: 'internal', format: 'csv', account: '昵称' })
  const b = await byName.douyin_works.execute({ source: 'internal', format: 'csv' })
  assert.notEqual(a.output, b.output)
  const report = await byName.douyin_report.execute({ id: snapshot.id, format: 'html' })
  assert.match(report.output, /\.html/)
  const files = await readdir(dir)
  assert.equal(files.length, 3)
  const html = await readFile(join(dir, files.find(name => name.endsWith('.html'))), 'utf8')
  assert.match(html, /connect-src 'none'/)
  // 导出的 CSV 必须带 UTF-8 BOM，否则 Windows Excel 打开是乱码。
  const csvFiles = files.filter(name => name.endsWith('.csv'))
  assert.equal(csvFiles.length, 2)
  for (const name of csvFiles) {
    const bytes = await readFile(join(dir, name))
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], name)
    assert.ok((await readFile(join(dir, name), 'utf8')).startsWith('\ufeff'), name)
  }
  assert.ok(calls.every(call => call.options.headers.Authorization === 'Bearer test-token'))
  assert.ok(calls.every(call => call.options.method === 'GET'))
})

test('CSV 导出一定以 UTF-8 BOM 开头：上游没带 BOM 也补上', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-plugin-bom-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  environment(t, 'PIPELINE_EXPORT_DIR', dir)
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  await fakeFetch(t, () => new Response('作品ID,点赞量\r\n1,10', { headers: { 'Content-Type': 'text/csv' } }))
  const result = await byName.douyin_works.execute({ source: 'internal', format: 'csv' })
  const file = result.output.replace('已导出：', '')
  const bytes = await readFile(file)
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  const text = await readFile(file, 'utf8')
  assert.ok(text.startsWith('\ufeff'))
  assert.match(text, /作品ID,点赞量/)
})

test('request errors preserve business status without exposing token', async t => {
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  await fakeFetch(t, () => new Response('{"error":"keyword_source_managed","message":"关键词由飞书管理"}', { status: 409 }))
  await assert.rejects(() => api('PATCH', '/keywords/1', { word: 'a' }), error => error.status === 409 && error.code === 'keyword_source_managed' && /飞书/.test(error.message))
})

test('new batch and writeback tools reject unsafe mappings and ambiguous modes before network',async t=>{
  const calls=await fakeFetch(t)
  const cases=[
    ['douyin_import_batch',{action:'commit',id:'batch',mapping:'{}'}],
    ['douyin_import_batch',{action:'remap',id:'batch',mapping:'{"workUrl":{"secret":1}}'}],
    ['douyin_import_batch',{action:'preview',url:'x',mapping:'{"__proto__":"x"}'}],
    ['douyin_writeback',{action:'preview',importId:'batch',url:'x',workIdField:'id',fields:'{"aweme_id":"id"}'}],
    ['douyin_writeback',{action:'preview',importId:'batch',workIdField:'id',fields:'{"aweme_id":"other"}'}],
    ['douyin_writeback',{action:'preview',url:'x',workIds:'123',workIdField:'id',fields:'{"digg_count":"a","share_count":"a"}'}],
    ['douyin_writeback',{action:'execute',id:'plan',workIds:'123'}],
    ['douyin_comment_list',{workId:'../secret'}],
  ]
  for(const [name,args] of cases) await assert.rejects(()=>byName[name].execute(args))
  assert.equal(calls.length,0)
})

test('writeback tools keep preview separate from execution and freeze import targets',async t=>{
  environment(t,'PIPELINE_BASE_URL','http://127.0.0.1:4770')
  const calls=await fakeFetch(t)
  await byName.douyin_writeback.execute({action:'preview',importId:'batch',workIdField:'fldId',fields:'{"aweme_id":"fldId","url":"fldUrl"}'})
  assert.deepEqual(JSON.parse(calls[0].options.body),{importId:'batch',workIdField:'fldId',fields:{aweme_id:'fldId',url:'fldUrl'}})
  assert.match(calls[0].url,/\/writebacks\/preview$/)
  await byName.douyin_writeback.execute({action:'get',id:'plan'})
  assert.equal(calls[1].options.method,'GET')
  await byName.douyin_writeback.execute({action:'execute',id:'plan'})
  assert.match(calls[2].url,/\/writebacks\/plan\/execute$/)
  assert.equal(calls[2].options.body,'{}')
  await byName.douyin_import_batch.execute({action:'commit',id:'batch'})
  assert.match(calls[3].url,/\/imports\/batch\/commit$/)
  assert.equal(calls[3].options.body,'{}')
})

test('task control tool sends exact empty JSON requests and cannot clear global pause implicitly',async t=>{
  environment(t,'PIPELINE_BASE_URL','http://127.0.0.1:4770')
  const calls=await fakeFetch(t,(url,opts)=> new Response(JSON.stringify(opts.method==='DELETE'?{deleted:true,jobId:'task-1'}:{job:{job_id:'task-1',status:'pausing'}})))
  for(const action of ['pause','resume','terminate','delete']) {
    await byName.douyin_job_control.execute({id:'task-1',action})
    assert.equal(calls.at(-1).url,`http://127.0.0.1:4770/jobs/task-1${action==='delete'?'':'/'+action}`)
    assert.equal(calls.at(-1).options.method,action==='delete'?'DELETE':'POST')
    assert.equal(calls.at(-1).options.body,'{}')
  }
  for(const args of [{id:'../jobs',action:'pause'},{id:'task-1',action:'restart'},{id:'task-1',action:'delete',force:true}]) await assert.rejects(()=>byName.douyin_job_control.execute(args))
  assert.equal(calls.length,4)
})

test('asset library tool only sends owned-asset fields and refuses download-shaped ids before network', async t => {
  const blocked = await fakeFetch(t)
  await assert.rejects(() => byName.douyin_med_studio.execute({ action: 'asset_create', title: '别人的成片', source: 'download' }))
  await assert.rejects(() => byName.douyin_med_studio.execute({ action: 'asset_create', title: '本院成片', source: 'own_finished', downloadId: 'x' }))
  await assert.rejects(() => byName.douyin_med_studio.execute({ action: 'clone_plan', assetIds: 'not-a-uuid' }))
  await assert.rejects(() => byName.douyin_med_studio.execute({ action: 'asset_update', id: 'download-1', authorizationStatus: 'authorized' }))
  assert.equal(blocked.length, 0)

  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const calls = await fakeFetch(t)
  await byName.douyin_med_studio.execute({
    action: 'asset_create',
    title: '本院热玛吉面诊成片',
    source: 'own_finished',
    authorizationStatus: 'authorized',
    soyoungSlug: 'thermage-flx',
    filePath: '/library/own-thermage.mp4',
    tags: '口播,面诊',
  })
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].url, 'http://127.0.0.1:4770/assets')
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    title: '本院热玛吉面诊成片',
    source: 'own_finished',
    authorizationStatus: 'authorized',
    soyoungSlug: 'thermage-flx',
    filePath: '/library/own-thermage.mp4',
    tags: ['口播', '面诊'],
  })
  const assetId = '11111111-1111-1111-1111-111111111111'
  await byName.douyin_med_studio.execute({ action: 'clone_plan', persona: 'doctor_ip', soyoungSlug: 'thermage-flx', assetIds: assetId })
  assert.deepEqual(JSON.parse(calls[1].options.body), { persona: 'doctor_ip', soyoungSlug: 'thermage-flx', assetIds: [assetId] })
  assert.match(calls[1].url, /\/studio\/clone-plan$/)
})

test('task control propagates global collection pause without a second request',async t=>{
  environment(t,'PIPELINE_BASE_URL','http://127.0.0.1:4770')
  const calls=await fakeFetch(t,()=>new Response('{"error":"global_collection_paused","message":"平台采集暂停"}',{status:409}))
  await assert.rejects(()=>byName.douyin_job_control.execute({id:'task-1',action:'resume'}),error=>error.status===409)
  assert.equal(calls.length,1)
  assert.match(calls[0].url,/\/jobs\/task-1\/resume$/)
})

test('med studio publish export is separate from draft generation and surfaces the credential gate', async t => {
  environment(t, 'PIPELINE_BASE_URL', 'http://127.0.0.1:4770')
  const calls = await fakeFetch(t, url => {
    if (String(url).endsWith('/export')) {
      return new Response(JSON.stringify({ error: 'credentials_incomplete', message: '未齐备时只能保存草稿，不能导出或标记为可发布文案。' }), { status: 403 })
    }
    return new Response(JSON.stringify({ gate: { ready: false } }), { status: 200 })
  })
  await assert.rejects(() => byName.douyin_med_studio.execute({ action: 'export_copy' }), /蓝图 ID/)
  assert.equal(calls.length, 0)
  await assert.rejects(
    () => byName.douyin_med_studio.execute({ action: 'export_copy', id: '11111111-1111-4111-8111-111111111111' }),
    error => error.status === 403 && /只能保存草稿/.test(error.message),
  )
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].url, 'http://127.0.0.1:4770/studio/blueprints/11111111-1111-4111-8111-111111111111/export')
  await byName.douyin_med_studio.execute({ action: 'credentials_save', institutionLicense: '医许-测试-1001' })
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].url, 'http://127.0.0.1:4770/studio/credentials')
  assert.deepEqual(JSON.parse(calls[1].options.body), { institutionLicense: '医许-测试-1001' })
  await byName.douyin_med_studio.execute({ action: 'credentials_get' })
  assert.equal(calls[2].options.method, 'GET')
  assert.equal(calls[2].url, 'http://127.0.0.1:4770/studio/credentials')
})

test('waited jobs report terminated honestly and paused as incomplete',async t=>{
  environment(t,'PIPELINE_BASE_URL','http://127.0.0.1:4770')
  let status='terminated'
  await fakeFetch(t,(_url,opts)=>new Response(JSON.stringify(opts.method==='POST'?{jobId:'task-1'}:{job_id:'task-1',status,type:'refresh'})))
  assert.equal((await byName.douyin_refresh.execute({scope:'internal'})).ok,false)
  status='paused'
  assert.match((await byName.douyin_refresh.execute({scope:'internal'})).output,/尚未完成/)
})
