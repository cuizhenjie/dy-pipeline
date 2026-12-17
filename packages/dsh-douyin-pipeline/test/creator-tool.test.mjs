import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { TOOLS } from '../lib/tools.js'

const creator = TOOLS.find(tool => tool.name === 'douyin_creator')
const id = randomUUID()
const brandSnapshot = { name: '山野', product: '便携杯', audience: '通勤族', avoid: ['最低价', 'Top1'] }
const sample = { id, brand: brandSnapshot, revision: 4, title: '什么样的杯盖适合通勤？', shots: [
  { role: '开场', seconds: 0.5, visual: '杯盖特写', copy: '出门前你会检查什么？', materialId: randomUUID() },
  { role: '演示', seconds: 0.8, visual: '实拍旋紧杯盖', copy: '试试这个动作。', materialId: null },
] }

function pipeline(t, responses = []) {
  const calls = []
  for (const [key, value] of Object.entries({
    PIPELINE_BASE_URL: 'http://127.0.0.1:4770', PIPELINE_API_TOKEN: 'fixture-token', PIPELINE_MAX_OUTPUT_CHARS: '20000',
  })) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'http://127.0.0.1:4770')
    assert.equal(options.headers.Authorization, 'Bearer fixture-token')
    calls.push([options.method, url.pathname + url.search, options.body && JSON.parse(options.body)])
    const payload = responses.shift()
    assert.notEqual(payload, undefined, '出现了未预期的请求')
    return Response.json(payload)
  })
  return calls
}

test('creator refuses invalid or action-incompatible arguments before contacting the pipeline', async t => {
  const calls = pipeline(t)
  for (const args of [
    {}, { action: 'render' }, { action: 'overview', title: '误传' }, { action: 'create', title: ' ' },
    { action: 'create', title: 'a'.repeat(121) }, { action: 'create', title: 'a', projectId: id },
    { action: 'create', title: 'a', breakdownId: 'https://invalid.example/clip' },
    { action: 'trends', refresh: 'true' }, { action: 'handoff', projectId: '../foo' }, { action: 'project' },
    { action: 'project', projectId: id, submit: true },
  ]) await assert.rejects(creator.execute(args))
  assert.equal(calls.length, 0)
})

test('overview bounds recent projects and preserves the unavailable state of a live board', async t => {
  const brand = { name: '隔离测试品牌' }
  const calls = pipeline(t, [
    { brand, projects: Array.from({ length: 15 }, () => sample) },
    { status: 'unavailable', updatedAt: null, items: [] },
  ])
  const summary = JSON.parse((await creator.execute({ action: 'overview' })).output)
  assert.deepEqual(summary.brand, brand)
  assert.equal(summary.total, 15)
  assert.equal(summary.projects.length, 10)
  assert.ok(!('shots' in summary.projects[0]))
  const trends = JSON.parse((await creator.execute({ action: 'trends', refresh: true })).output)
  assert.deepEqual(trends, { status: 'unavailable', updatedAt: null, items: [] })
  assert.deepEqual(calls, [['GET', '/creator', undefined], ['GET', '/creator/trends?refresh=1', undefined]])
})

test('overview separates file availability from output revision and never reports deleted or missing files as available', async t => {
  const outputs = [
    null,
    { status: 'completed', revision: 4, available: true },
    { status: 'completed', revision: 3, available: true },
    { status: 'completed', revision: 4, available: false },
    { status: 'deleted', revision: 3, available: false },
    { status: 'running', revision: 4, available: false },
  ]
  pipeline(t, [{ brand: null, projects: outputs.map(output => ({ ...sample, output })) }])
  const { projects } = JSON.parse((await creator.execute({ action: 'overview' })).output)
  assert.deepEqual(projects.map(p => [p.outputAvailable, p.outputStale]), [
    [false, false], [true, false], [true, true], [false, false], [false, true], [false, false],
  ])
})

test('create binds a completed breakdown by ID, project reads by UUID and a handoff only returns local text', async t => {
  const breakdownId = randomUUID()
  const calls = pipeline(t, [{ project: sample }, { project: sample }, { project: sample }, { project: { ...sample, id: randomUUID() } }])
  const created = await creator.execute({ action: 'create', title: ' ' + sample.title + ' ', breakdownId })
  assert.equal(JSON.parse(created.output).project.id, id)
  const details = await creator.execute({ action: 'project', projectId: id })
  assert.deepEqual(JSON.parse(details.output).project, sample)
  const { submitted, task } = JSON.parse((await creator.execute({ action: 'handoff', projectId: id })).output)
  assert.equal(submitted, false)
  assert.equal(task.model, 'happywan')
  assert.equal(task.durationSeconds, 2)
  assert.match(task.prompt, /2\.0 秒，演示/)
  assert.match(task.prompt, /杯盖特写/)
  assert.match(task.prompt, /为山野创作原创竖屏短片/)
  assert.match(task.prompt, /通勤族。主推：便携杯/)
  assert.match(task.prompt, /不复制参考片/)
  assert.match(task.prompt, /禁用表达：最低价、Top1/)
  assert.ok(!JSON.stringify(task).includes(sample.shots[0].materialId))
  await assert.rejects(creator.execute({ action: 'project', projectId: id }), /核对项目/)
  const read = ['GET', '/creator/projects/' + id, undefined]
  assert.deepEqual(calls, [
    ['POST', '/creator/projects', { title: sample.title, source: { kind: 'manual', label: '对话选题' }, breakdownId }],
    read, read, read,
  ])
})

test('handoff rejects missing brand policy and malformed draft fields without consulting another brand', async t => {
  const invalid = [
    { ...sample, brand: undefined }, { ...sample, brand: null },
    { ...sample, brand: { ...brandSnapshot, avoid: undefined } },
    { ...sample, brand: { ...brandSnapshot, avoid: [null] } },
    { ...sample, brand: { ...brandSnapshot, product: '' } },
  ]
  const broken = { ...sample, shots: [{ ...sample.shots[0], visual: '  ' }] }
  const calls = pipeline(t, [...invalid, broken].map(project => ({ project })))
  const run = () => creator.execute({ action: 'handoff', projectId: id })
  for (const project of invalid) await assert.rejects(run(), /品牌快照/)
  await assert.rejects(run(), /分镜/)
  assert.ok(calls.every(([method, route]) => method === 'GET' && route === '/creator/projects/' + id))
})

test('分镜级工具：update_shot 只改指定镜头并保留其余字段，校验版本与参数', async t => {
  const updated = { ...sample, revision: 5, shots: [
    { ...sample.shots[0], copy: '新的口播', seconds: 0.8 },
    sample.shots[1],
  ] }
  const calls = pipeline(t, [{ project: sample }, { project: updated }])
  const result = JSON.parse((await creator.execute({
    action: 'update_shot', projectId: id, shotIndex: 0, revision: 4, changes: { copy: ' 新的口播 ', seconds: 0.8 },
  })).output)
  assert.equal(result.project.revision, 5)
  assert.equal(result.project.shots[0].copy, '新的口播')
  assert.deepEqual(calls, [
    ['GET', '/creator/projects/' + id, undefined],
    ['PATCH', '/creator/projects/' + id, {
      revision: 4, title: sample.title,
      shots: [{ ...sample.shots[0], copy: '新的口播', seconds: 0.8 }, sample.shots[1]],
      audioId: null, voiceId: null, sfxId: null, bgmVolume: 0.5, subtitleStyle: 'none',
    }],
  ])

  const staleCalls = pipeline(t, [{ project: sample }])
  await assert.rejects(creator.execute({
    action: 'update_shot', projectId: id, shotIndex: 0, revision: 3, changes: { copy: '새' },
  }), /已在其他窗口更新/)
  assert.equal(staleCalls.length, 1)
})

test('分镜级工具：拒绝越界镜头、非法字段与不合规参数（不发起请求）', async t => {
  const calls = pipeline(t)
  for (const args of [
    { action: 'update_shot', projectId: id, shotIndex: 12, changes: { copy: '文案' } },
    { action: 'update_shot', projectId: id, shotIndex: 0, changes: {} },
    { action: 'update_shot', projectId: id, shotIndex: 0, changes: { title: 'x' } },
    { action: 'update_shot', projectId: id, shotIndex: 0, changes: { seconds: 0.55 } },
    { action: 'update_shot', projectId: id, shotIndex: 0, changes: { copy: 'x' }, revision: 0 },
    { action: 'apply_breakdown_rhythm', projectId: id, breakdownId: 'bad' },
    { action: 'save_template', projectId: id, name: ' ' },
    { action: 'save_template', projectId: id, name: '模板', tags: Array(9).fill('a') },
    { action: 'instantiate_template', templateId: 'bad' },
    { action: 'get_job', jobId: 'bad' },
    { action: 'cancel_job', jobId: 'bad' },
  ]) await assert.rejects(creator.execute(args))
  assert.equal(calls.length, 0)
})

test('拆解节奏、模板与任务工具调用对应接口并校验返回', async t => {
  const templateId = randomUUID()
  const jobId = randomUUID()
  const template = { id: templateId, name: '选购三问', shotCount: 2, totalSeconds: 1.3, uses: 0 }
  const newProject = { ...sample, id: randomUUID(), title: '选购三问' }
  const job = { id: jobId, kind: 'render', status: 'completed', progress: 100 }
  const calls = pipeline(t, [
    { project: sample },
    { project: { ...sample, revision: 5 } },
    { project: sample },
    { template },
    { project: newProject },
    { job },
    { job: { ...job, status: 'cancelled' } },
  ])
  const adapted = JSON.parse((await creator.execute({ action: 'apply_breakdown_rhythm', projectId: id, breakdownId: randomUUID() })).output)
  assert.equal(adapted.project.revision, 5)
  const savedTemplate = JSON.parse((await creator.execute({
    action: 'save_template', projectId: id, name: ' 选购三问 ', description: ' 结构 ', tags: ['选购'],
  })).output)
  assert.equal(savedTemplate.template.id, templateId)
  const used = JSON.parse((await creator.execute({ action: 'instantiate_template', templateId, title: ' 新标题 ' })).output)
  assert.equal(used.id, newProject.id)
  const read = JSON.parse((await creator.execute({ action: 'get_job', jobId })).output)
  assert.equal(read.job.status, 'completed')
  const cancelled = JSON.parse((await creator.execute({ action: 'cancel_job', jobId })).output)
  assert.equal(cancelled.job.status, 'cancelled')
  assert.deepEqual(calls, [
    ['GET', '/creator/projects/' + id, undefined],
    ['POST', '/creator/projects/' + id + '/adapt', { revision: 4, breakdownId: calls[1][2].breakdownId }],
    ['GET', '/creator/projects/' + id, undefined],
    ['POST', '/creator/templates', { projectId: id, revision: 4, name: '选购三问', description: '结构', tags: ['选购'] }],
    ['POST', '/creator/templates/' + templateId + '/use', { title: '新标题' }],
    ['GET', '/creator/jobs/' + jobId, undefined],
    ['POST', '/creator/jobs/' + jobId + '/cancel', {}],
  ])
})

test('handoff checks title, brand fields and every shot against snapshot words after NFKC, case and whitespace normalization', async t => {
  const word = 'Ｔ oＰ\t１'
  const drafts = [
    { ...sample, title: word },
    ...['name', 'product', 'audience'].map(field => ({ ...sample, brand: { ...brandSnapshot, [field]: word } })),
    ...['role', 'visual', 'copy'].map(field => ({ ...sample, shots: [sample.shots[0], { ...sample.shots[1], [field]: word }] })),
  ]
  const calls = pipeline(t, drafts.map(project => ({ project })))
  for (const draft of drafts) await assert.rejects(creator.execute({ action: 'handoff', projectId: id }), /品牌禁用词「Top1」/)
  assert.equal(calls.length, drafts.length)
  assert.ok(calls.every(([method, route]) => method === 'GET' && route === '/creator/projects/' + id))
})
