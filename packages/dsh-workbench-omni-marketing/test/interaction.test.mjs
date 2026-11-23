// 全链路交互验收：jsdom 渲染真实构建产物 lib/client.js，
// fetch 桥接到真实服务端 dsh/index.js 的 handler，数据真实落盘。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import React from 'react'
import { apply } from '../dsh/index.js'
import { copy } from '../src/client/copy.js'

// react-dom 在模块求值时依据 document 检测 input 事件支持（ChangeEventPlugin），
// 必须先装好 jsdom 全局再动态导入，否则受控文本输入的 onChange 不生效。
let createRoot
let act

const zh = copy.zh
let handler = null
let dom

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.URL.createObjectURL = () => 'blob:omni-test'
  globalThis.URL.revokeObjectURL = () => {}
  dom.window.HTMLAnchorElement.prototype.click = () => {}
  createRoot = (await import('react-dom/client')).createRoot
  act = (await import('react-dom/test-utils')).act

  // 浏览器 fetch（相对路径）→ 真实服务端 fetch handler
  globalThis.fetch = (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input.url
    const url = new URL(raw, 'http://localhost')
    return handler(new Request(url, init))
  }

  let factory = null
  dom.window.__ModuleLoader__ = { load: ({ factory: f }) => { factory = f } }
  const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  new Function(code)()
  const workbench = factory(id => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
  workbench.apply({
    locale: { register() {}, bind: () => key => zh[key] ?? key },
    effect: fn => fn(),
    desktopWorkbenches: { register: (meta, panel) => { Panel = panel } },
  })
})

after(() => { dom.window.close() })

let Panel = null

const settle = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

async function boot(page) {
  const rootDir = await mkdtemp(join(tmpdir(), 'omni-ui-'))
  const ctx = { effect: fn => fn(), connection: { fetch: { register: opts => { handler = opts.fetch } } } }
  apply(ctx, { root: rootDir })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(React.createElement(Panel)) })
  await settle()
  const m = {
    container,
    $: selector => container.querySelector(selector),
    $$: selector => Array.from(container.querySelectorAll(selector)),
    text: () => container.textContent,
    async go(target) {
      const btn = m.$$('.omni-nav-item').find(b => b.title === zh[`nav.${target}`])
      assert.ok(btn, `nav item ${target} exists`)
      await act(async () => { btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
      await settle()
    },
    async click(el) {
      await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
      await settle()
    },
    async input(el, value) {
      const proto = el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype
        : el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype
      await act(async () => {
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
        el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      })
    },
    async destroy() {
      await act(async () => root.unmount())
      container.remove()
    },
  }
  if (page) await m.go(page)
  return m
}

async function apiGet(resource) {
  const res = await handler(new Request(`http://localhost/api/omni-marketing.data?resource=${resource}`))
  return (await res.json()).data
}

test('dashboard loads real KPIs and charts through the full stack', async () => {
  const m = await boot()
  assert.match(m.$('.omni-page-eyebrow').textContent, /01 \/ DASHBOARD/)
  assert.equal(m.$$('.omni-kpis > *').length, 4)
  const seed = await apiGet('dashboard')
  assert.ok(m.text().includes(seed.kpis[0].label) || m.$$('.omni-kpi-value').length === 4)
  assert.ok(m.$('.omni-chart-svg'), 'trend chart renders')
  assert.equal(m.$$('.omni-bar-row').length, 6, 'channel comparison lists six channels')
  assert.ok(m.$$('.omni-funnel-row').length >= 3, 'funnel renders stages')
  await m.destroy()
})

test('channels render six cards including the disconnected state', async () => {
  const m = await boot('channels')
  assert.equal(m.$$('.omni-channels-grid > *').length, 6)
  const channels = await apiGet('channels')
  const disconnected = channels.filter(c => c.status === 'disconnected').length
  assert.ok(disconnected >= 1, 'seed has disconnected channels')
  const errorBadges = m.$$('.omni-badge.error').length
  assert.equal(errorBadges, disconnected, 'disconnected channels show error badges')
  await m.destroy()
})

test('campaign create writes through to the server and refreshes the list', async () => {
  const m = await boot('campaigns')
  const before = await apiGet('campaigns')
  const createBtn = m.$$('.omni-filter-bar .omni-btn.primary')[0]
  await m.click(createBtn)
  const modal = m.$('.omni-modal')
  assert.ok(modal, 'create modal opens')
  assert.equal(modal.getAttribute('aria-modal'), 'true')
  // 空表单提交 → 校验错误且保留输入
  const submit = () => Array.from(modal.querySelectorAll('.omni-modal-foot .omni-btn.primary'))[0]
  await m.click(submit())
  assert.ok(modal.querySelector('.omni-form-error[role="alert"]'), 'validation error announced')
  await m.input(modal.querySelectorAll('input.omni-input')[0], 'TDD 全链路验收活动')
  await m.input(modal.querySelectorAll('input.omni-input')[1], '88000')
  await m.click(submit())
  await settle()
  assert.ok(!m.$('.omni-modal'), 'modal closes after success')
  const after = await apiGet('campaigns')
  assert.equal(after.length, before.length + 1)
  assert.equal(after[0].name, 'TDD 全链路验收活动')
  assert.equal(after[0].status, 'draft')
  assert.ok(m.text().includes('TDD 全链路验收活动'), 'list shows the new campaign')
  await m.destroy()
})

test('campaign toggle switches a running campaign to paused', async () => {
  const m = await boot('campaigns')
  const campaigns = await apiGet('campaigns')
  const running = campaigns.find(c => c.status === 'running')
  assert.ok(running, 'seed has a running campaign')
  const toggleBtn = m.$$('tbody .omni-btn.small')[0]
  await m.click(toggleBtn)
  await settle()
  const updated = (await apiGet('campaigns')).find(c => c.id === running.id)
  assert.equal(updated.status, 'paused')
  await m.destroy()
})

test('agent run posts a task and appends a run record', async () => {
  const m = await boot('agents')
  const beforeRuns = (await apiGet('agents')).runs.length
  const firstCard = m.$$('.omni-agents-grid > *')[0]
  await m.input(firstCard.querySelector('input.omni-input'), '生成 3 条 618 预热短视频脚本')
  await m.click(firstCard.querySelector('.omni-agent-run .omni-btn.primary'))
  await settle()
  const data = await apiGet('agents')
  assert.equal(data.runs.length, beforeRuns + 1)
  assert.equal(data.runs[0].task, '生成 3 条 618 预热短视频脚本')
  assert.ok(m.text().includes('生成 3 条 618 预热短视频脚本'), 'run table shows the new task')
  assert.equal(firstCard.querySelector('input.omni-input').value, '', 'input clears after success')
  await m.destroy()
})

test('material review approves a pending asset', async () => {
  const m = await boot('materials')
  const materials = await apiGet('materials')
  const pending = materials.find(x => x.status === 'review')
  assert.ok(pending, 'seed has a review material')
  const approveBtn = m.$$('.omni-material-actions .omni-btn')[0]
  await m.click(approveBtn)
  await settle()
  const updated = (await apiGet('materials')).find(x => x.id === pending.id)
  assert.equal(updated.status, 'active')
  assert.equal(m.$$('.omni-material-actions').length,
    materials.filter(x => x.status === 'review').length - 1, 'one fewer pending review card')
  await m.destroy()
})

test('publish create fans out to channels and retry recovers a failed target', async () => {
  const m = await boot('publish')
  const beforeTasks = await apiGet('publish')
  // 创建：填写标题，勾选抖音 + 微博（断连 → failed）
  const form = m.$('.omni-publish-layout > div:last-child')
  await m.input(form.querySelector('input.omni-input'), 'TDD 联合发布验收')
  const chips = Array.from(form.querySelectorAll('.omni-checkbox-chip input[type="checkbox"]'))
  for (const index of [0, 5]) {
    await act(async () => { chips[index].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  }
  await m.click(form.querySelector('button.omni-btn.primary'))
  await settle()
  const tasks = await apiGet('publish')
  assert.equal(tasks.length, beforeTasks.length + 1)
  const created = tasks[0]
  assert.equal(created.title, 'TDD 联合发布验收')
  assert.equal(created.targets.find(x => x.channel === 'douyin').status, 'published')
  assert.equal(created.targets.find(x => x.channel === 'weibo').status, 'failed')
  assert.ok(m.text().includes('TDD 联合发布验收'))
  // 重试：微博断连不可重试 → 页面级错误提示
  const weiboRetry = Array.from(m.$$('.omni-publish-task'))[0]
    .querySelector('.omni-publish-target:last-child .omni-btn')
  await m.click(weiboRetry)
  assert.ok(m.$('.omni-form-error[role="alert"]'), 'disconnected retry surfaces an error')
  await m.destroy()
})

test('publish retry on an authorized channel flips failed to published', async () => {
  const m = await boot('publish')
  const tasks = await apiGet('publish')
  const task = tasks.find(t => t.targets.some(x => x.status === 'failed' && x.channel !== 'weibo'))
  assert.ok(task, 'seed has a retryable failed target')
  const failedTarget = task.targets.find(x => x.status === 'failed' && x.channel !== 'weibo')
  const retryBtns = m.$$('.omni-publish-target .omni-btn')
  // 找到对应渠道的重试按钮（第一个可重试目标）
  const targetRows = m.$$('.omni-publish-target')
  const row = targetRows.find(r => r.textContent.includes(zh['publish.retry']) &&
    !r.querySelector('.omni-publish-target-error')?.textContent.includes('微博'))
  assert.ok(row || retryBtns.length > 0)
  await m.click(retryBtns[retryBtns.length - 1])
  await settle()
  const updated = (await apiGet('publish')).find(t => t.id === task.id)
  const target = updated.targets.find(x => x.channel === failedTarget.channel)
  assert.equal(target.status, 'published')
  await m.destroy()
})

test('lead stage select persists the transition', async () => {
  const m = await boot('leads')
  const leads = await apiGet('leads')
  const target = leads[0]
  const nextStage = target.stage === 'converted' ? 'following' : 'converted'
  const stageSelect = m.$$('tbody select[aria-label]')[0]
  await m.input(stageSelect, nextStage)
  await settle()
  const updated = (await apiGet('leads')).find(l => l.id === target.id)
  assert.equal(updated.stage, nextStage)
  await m.destroy()
})

test('reports render aggregated numbers and export shows a pausable toast', async () => {
  const m = await boot('reports')
  const reports = await apiGet('reports')
  assert.ok(m.text().includes(`¥${new Intl.NumberFormat('zh-CN').format(Math.round(reports.summary.totalSpend))}`))
  assert.ok(m.$$('tbody tr').length > 0, 'by-channel and by-campaign tables render')
  const exportBtn = m.$$('.omni-btn.ghost.small')[0]
  await m.click(exportBtn)
  const toast = m.$('.omni-toast[role="status"]')
  assert.ok(toast, 'export toast appears')
  // 悬停暂停：超过 2400ms 仍存在；移开后 1200ms 内消失
  // React 的 enter/leave 由 mouseover/mouseout 合成
  await act(async () => { toast.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })) })
  await new Promise(resolve => setTimeout(resolve, 2700))
  assert.ok(m.$('.omni-toast'), 'toast stays while hovered')
  await act(async () => { m.$('.omni-toast').dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true })) })
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.ok(!m.$('.omni-toast'), 'toast dismisses after hover leaves')
  await m.destroy()
})

test('loading surface shows the 15s slow-loading hint instead of spinning forever', async () => {
  const m = await boot()
  handler = () => new Promise(() => {}) // 请求挂起
  await m.go('channels')
  await act(async () => {})
  assert.ok(m.$('.omni-loading[role="status"]'), 'loading state visible')
  assert.ok(!m.$('.omni-loading-slow'), 'no slow hint before 15s')
  await new Promise(resolve => setTimeout(resolve, 15200))
  await act(async () => {})
  assert.ok(m.$('.omni-loading-slow'), 'slow hint appears after 15s')
  assert.ok(m.$('.omni-loading-slow').textContent.includes(zh['common.loadingSlow']))
  await m.destroy()
})
