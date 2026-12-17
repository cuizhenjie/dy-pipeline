// 克隆入口：调用内部克隆视频 skill（med-clone-studio 的 douyin_med_studio clone_plan），
// 把一条对标作品换成自己人设与项目的 5 镜合规双栏分镜，并支持单文件离线 HTML 交付。
import { escapeHtml as esc } from './report-view.js'
import { LoadingState, Modal } from './components.js'

const PERSONAS = [
  { id: 'doctor_ip', label: '执业医生专业科普 IP' },
  { id: 'consultant_ip', label: '医美美学顾问避坑 IP' },
  { id: 'diary_ip', label: '求美真实体验科普日志 IP' },
]

const $ = id => document.getElementById(id)

export function createClonePlan({ request, withBusy, announce, reportError }) {
  const dialog = $('clone-plan-dialog')
  const modal = dialog ? Modal(dialog) : null
  const form = $('clone-plan-form')
  const result = $('clone-plan-result')
  const errorBox = $('clone-plan-error')
  const title = $('clone-plan-title')
  let target = null
  let items = []

  function personaOptions() {
    return PERSONAS.map(persona => `<option value="${esc(persona.id)}">${esc(persona.label)}</option>`).join('')
  }

  async function loadProjects() {
    try {
      const { items: rows } = await request('/soyoung/items?kind=project&limit=100')
      items = rows || []
    } catch {
      items = []
    }
    const select = form.elements.soyoungSlug
    select.innerHTML = `<option value="">自动匹配（按作品内容）</option>` + items.map(item => `<option value="${esc(item.slug)}">${esc(item.name || item.slug)}${item.category ? ' · ' + esc(item.category) : ''}</option>`).join('')
  }

  function complianceHtml(compliance) {
    const status = compliance?.status === 'warning' ? 'warn' : 'ok'
    const hits = compliance?.hits || []
    return `<div class="compliance-box ${status}">
      <strong>医疗广告合规：${hits.length ? `发现 ${hits.length} 处风险词（已给出替换建议）` : '暂未命中高风险违禁词'}</strong>
      ${hits.length ? `<ul>${hits.map(hit => `<li><code>${esc(hit.term)}</code>（${esc(hit.category)}）→ 建议替换为「${esc(hit.replacement)}」</li>`).join('')}</ul>` : ''}
    </div>`
  }

  function renderPlan(blueprint) {
    const payload = blueprint?.payload || {}
    const bench = payload.worthBenchmarking || {}
    const shots = payload.shots || []
    const rows = shots.map(shot => {
      const ref = shot.originalRef || {}
      const frameUrl = ref.breakdownId && ref.frame && /^frame-\d{3}\.jpg$/i.test(ref.frame)
        ? `/douyin-pipeline/api/breakdowns/${encodeURIComponent(ref.breakdownId)}/assets/${encodeURIComponent(ref.frame)}`
        : ''
      return `<tr>
        <td><strong>${esc(shot.timeRange)}</strong><small>${esc(shot.beatLabel || '')}</small></td>
        <td class="shot-ref-cell">${frameUrl ? `<img class="ref-thumb" loading="lazy" src="${esc(frameUrl)}" alt="原片参考帧">` : ''}<div><strong>原片 ${esc(ref.timeRange || shot.timeRange)}</strong><small>${esc(ref.editingNote || '')}</small><p>${esc(ref.visualSummary || '')}</p></div></td>
        <td><p><strong>画面：</strong>${esc(shot.visual)}</p><p><strong>口播：</strong>${esc(shot.voiceover)}</p><div class="tags"><span class="tag">花字：${esc(shot.overlayText)}</span>${(shot.remixTechniques || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div></td>
      </tr>`
    }).join('')
    const follow = (payload.followUpTopics || []).map(topic => `<li>${esc(topic)}</li>`).join('')
    const borrow = (bench.borrowStructure || []).map(item => `<li>${esc(item)}</li>`).join('')
    const replace = (bench.replaceContent || []).map(item => `<li>${esc(item)}</li>`).join('')
    const prompt = payload.agentDeepPrompt || ''
    const exportHref = blueprint?.blueprint_id ? `/douyin-pipeline/api/studio/blueprints/${encodeURIComponent(blueprint.blueprint_id)}/export.html` : ''
    result.innerHTML = `
      <div class="card-heading"><div><h3>${esc(blueprint.title || '合规克隆方案')}</h3><small class="mono">${esc(blueprint.blueprint_id || '')}</small></div><div class="cell-actions"><span class="tag">人设：${esc(payload.persona?.label || '')}</span>${payload.targetProject ? `<span class="tag">项目：${esc(payload.targetProject.name || '')}</span>` : ''}${exportHref ? `<a class="button" href="${esc(exportHref)}" download>导出离线 SOP (.html)</a>` : ''}</div></div>
      <p class="helper">${esc(bench.verdict || '')}${payload.benchmarkWork ? ' · 对标作品 ' + esc(payload.benchmarkWork.aweme_id || '') : ''}</p>
      ${complianceHtml(payload.compliance)}
      <div class="matrix-columns">
        <div class="scope-note"><strong>借用结构（可复用）</strong><ul>${borrow}</ul></div>
        <div class="scope-note"><strong>替换内容（严禁搬运）</strong><ul>${replace}</ul></div>
      </div>
      <h4>原片参考 vs 我方医美合规 · 双栏分镜表</h4>
      <div class="table-wrap"><table class="dual-storyboard"><thead><tr><th>时间 / 节拍</th><th>原片参考（仅借节奏）</th><th>我方原创合规分镜</th></tr></thead><tbody>${rows}</tbody></table></div>
      <h4>系列化续集选题</h4><ol>${follow}</ol>
      ${prompt ? `<div class="scope-note"><strong>精修提示词（可复制给对话助手）</strong><p>${esc(prompt)}</p><div class="card-actions"><button type="button" data-copy-prompt>复制提示词</button></div></div>` : ''}
      <p class="helper">方案已存入蓝图库，可在「AI 选题与拆解 → 历史方案」里回看。</p>`
  }

  async function generate() {
    if (!target?.workId) return
    result.innerHTML = LoadingState('正在生成双栏合规克隆分镜…', '正在结合所选人设、医美项目与原片节奏生成 5 镜脚本并执行违禁词自检。')
    const body = {
      workId: target.workId,
      persona: form.elements.persona.value,
      openingText: form.elements.opening.value.trim() || undefined,
    }
    const slug = form.elements.soyoungSlug.value
    if (slug) body.soyoungSlug = slug
    const { blueprint } = await request('/studio/clone-plan', { method: 'POST', body })
    renderPlan(blueprint)
    announce?.('双栏克隆方案已生成，可导出离线 SOP HTML 或继续精修口播与花字。')
  }

  async function open({ workId, workTitle } = {}) {
    if (!dialog || !form) return
    target = { workId: workId || '' }
    title.textContent = workTitle ? `克隆 · ${workTitle}` : '克隆此视频'
    errorBox.hidden = true
    result.replaceChildren()
    form.elements.opening.value = ''
    form.elements.persona.innerHTML = personaOptions()
    if (!dialog.open) modal.show()
    await loadProjects()
  }

  form?.addEventListener('submit', event => {
    event.preventDefault()
    withBusy(event.submitter, async () => {
      errorBox.hidden = true
      try {
        await generate()
      } catch (error) {
        result.replaceChildren()
        errorBox.textContent = error.message || '克隆方案生成失败，请检查医美词库与模型设置。'
        errorBox.hidden = false
        reportError?.(error)
      }
    })
  })

  result?.addEventListener('click', event => {
    const button = event.target.closest('[data-copy-prompt]')
    if (!button) return
    const text = button.closest('.scope-note')?.querySelector('p')?.textContent || ''
    const write = navigator.clipboard?.writeText?.(text)
    if (write?.then) write.then(() => announce?.('提示词已复制。'), () => reportError?.(new Error('复制失败，请手动选中提示词。')))
    else reportError?.(new Error('当前环境不支持剪贴板，请手动选中提示词复制。'))
  })

  $('clone-plan-close')?.addEventListener('click', () => dialog?.close())
  dialog?.addEventListener('close', () => { target = null; result?.replaceChildren() })

  return { open, dispose() { modal?.dispose() } }
}
