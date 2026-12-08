import assert from 'node:assert/strict'
import { TOOLS } from '../lib/tools.js'
import { TOOL_NAMES } from '../lib/tool-manifest.js'
import { apply } from '../lib/index.js'

const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('契约检查不得发出网络请求') }
const registered = [], cleanup = []
let provider
try {
  apply({
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
    tools: { register(tool) { registered.push(tool); return () => registered.splice(registered.indexOf(tool), 1) } },
    webServer: { register() { return () => {} } },
    skills: { registerProvider(create) { provider = create(); return () => { provider = undefined } } },
  })
  assert.equal(registered.length, TOOL_NAMES.length)
  assert.equal(new Set(registered.map(tool => tool.name)).size, TOOL_NAMES.length)
  assert.deepEqual(registered.map(tool => tool.name).sort(), [...TOOL_NAMES].sort())
  assert.ok(registered.every(tool => tool.name.startsWith('douyin_') && tool.description && tool.parameters && typeof tool.execute === 'function' && tool.output))
  const byName = Object.fromEntries(registered.map(tool => [tool.name, tool]))
  for (const [name, args] of [['douyin_keyword_add', {}], ['douyin_keyword_remove', { id: 123 }], ['douyin_import_links', {}], ['douyin_bitable_sync', { direction: 'invalid' }], ['douyin_works', { source: 'weibo' }], ['douyin_report', { id: '../../config' }]]) {
    await assert.rejects(() => byName[name].execute(args))
  }
  for (const name of ['douyin_search', 'douyin_import_links', 'douyin_refresh', 'douyin_bitable_sync']) assert.match(byName[name].description, /真实动作/)
  const candidates = await provider.list()
  assert.equal(candidates.length, 6)
  for (const candidate of candidates) assert.ok((await provider.get(candidate)).content.length > 100)
  assert.equal(byName.douyin_status.output.render({}, { ok: true, output: '真实文本' })[0].text, '真实文本')
  cleanup.reverse().forEach(dispose => dispose())
  assert.equal(registered.length, 0)
  assert.equal(provider, undefined)
  console.log(`通过：${TOOLS.length} 个工具、${candidates.length} 个随包技能、无网络参数检查及注销生命周期。`)
} finally { globalThis.fetch = originalFetch }
