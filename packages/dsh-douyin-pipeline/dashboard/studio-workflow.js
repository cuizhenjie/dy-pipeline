import { escapeHtml as esc } from './report-view.js'
import { EmptyState, Table, formatTimestamp } from './components.js'

const $ = id => document.getElementById(id)
const num = value => value == null ? '未获取' : Number(value).toLocaleString('zh-CN')

const BLUEPRINT_KIND_LABEL = {
  hook_lab: 'Hook-Lab 拆解',
  topic_radar: '热点选题雷达',
  clone_plan: '合规克隆分镜',
}

function renderBlueprintDetail(bp, { interactive = true } = {}) {
  const p = bp?.payload || {}
  const compliance = p.compliance || {}
  const complianceHtml = `<div class="compliance-box ${compliance.status === 'warning' ? 'warn' : ''}"><strong>医疗广告合规状态：${compliance.status === 'warning' ? `发现 ${compliance.hits?.length || 0} 处风险词（已自动提供替换建议）` : '暂未命中高风险违禁词'}</strong>${compliance.hits?.length ? `<ul>${compliance.hits.map(h => `<li><code>${esc(h.term)}</code>（${esc(h.category)}）→ 建议替换为「${esc(h.replacement)}」</li>`).join('')}</ul>` : ''}</div>`

  if (bp.kind === 'topic_radar') {
    const rows = (p.topics || []).map((t, i) => `<tr><td><strong>#${esc(t.rank)} ${esc(t.title)}</strong><small>${esc(t.category)} · ${esc(t.targetProject)} · 推荐分 ${esc(t.potentialScore)}</small></td><td><p>${esc(t.hook3s)}</p><small>痛点：${esc(t.audiencePain)} · 角度：${esc(t.contentAngle)}</small></td><td>${esc(t.ctaDesign)}</td>${interactive ? `<td><button type="button" data-use-topic="${i}">用此选题拆解</button></td>` : ''}</tr>`).join('')
    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div></div>${complianceHtml}<div class="table-wrap"><table><thead><tr><th>选题标题</th><th>黄金3秒 Hook 与切入点</th><th>合规 CTA</th>${interactive ? '<th>操作</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`
  }

  if (bp.kind === 'hook_lab') {
    const hb = p.hookBreakdown || {}
    const ws = p.workSummary || {}
    const stats = ws.stats || {}
    const steps = (p.scriptStructure || []).map(s => `<tr><td><strong>${esc(s.phase)}</strong></td><td>${esc(s.goal)}</td><td>${esc(s.detail)}</td></tr>`).join('')
    const hooks = (p.rewriteHooks || []).map((h, i) => `<li>${esc(h)}${interactive ? ` <button type="button" data-use-opening="${i}">用此开场创作分镜</button>` : ''}</li>`).join('')
    const pains = (p.audienceInsights?.topPainBuckets || []).map(b => `<span class="tag">${esc(b.label)} (${esc(b.count)})</span>`).join('')
    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div></div>
      ${ws.aweme_id ? `<p>对标作者：<strong>${esc(ws.author)}</strong> · 赞 ${num(stats.digg_count)} / 评 ${num(stats.comment_count)} / 藏 ${num(stats.collect_count)} / 分享 ${num(stats.share_count)}</p>` : ''}
      ${complianceHtml}
      <div class="scope-note"><strong>Hook 模型：${esc(hb.hookType || '待识别')}</strong><p>开头原句：${esc(hb.openingText || '')}</p><p>心理学机制：${esc(hb.psychology || '')}</p><p>流量信号：${esc((hb.viralSignals || []).join('；'))}</p></div>
      ${pains ? `<div class="tags">${pains}</div>` : ''}
      <h3>四段式叙事结构逆向</h3><div class="table-wrap"><table><thead><tr><th>阶段</th><th>核心目标</th><th>拆解洞察</th></tr></thead><tbody>${steps}</tbody></table></div>
      <h3>5 条医美垂类黄金 3 秒改写钩子</h3><ol>${hooks}</ol>`
  }

  const wb = p.worthBenchmarking || {}
  const shots = (p.shots || []).map(s => `<tr><td><strong>${esc(s.timeRange)}</strong></td><td>${esc(s.visual)}</td><td>${esc(s.voiceover)}</td><td><span class="tag">${esc(s.overlayText)}</span></td></tr>`).join('')
  const follow = (p.followUpTopics || []).map(f => `<li>${esc(f)}</li>`).join('')
  return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div></div>
    <p>人设：<strong>${esc(p.persona?.label || '')}</strong> · ${esc(p.persona?.tone || '')}</p>
    ${complianceHtml}
    <div class="matrix-columns">
      <div class="scope-note"><strong>借用结构（可复用）</strong><ul>${(wb.borrowStructure || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div class="scope-note"><strong>替换内容（严禁搬运）</strong><ul>${(wb.replaceContent || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
    </div>
    <h3>5 镜逐秒合规克隆分镜表</h3><div class="table-wrap"><table><thead><tr><th>时间轴</th><th>镜头画面</th><th>合规口播台词</th><th>屏幕花字</th></tr></thead><tbody>${shots}</tbody></table></div>
    <h3>系列化续集选题</h3><ol>${follow}</ol>
    <div class="scope-note"><strong>DSH 对话助手精修提示词（可复制发给左侧 AI 对话框）</strong><p>${esc(p.agentDeepPrompt || '')}</p></div>`
}

export function createStudioWorkflow({ request, withBusy, announce, showView }) {
  let blueprintsCache = []
  let historyRevision = 0
  async function loadBlueprints() {
    const ticket = ++historyRevision
    const res = await request('/studio/blueprints?limit=30')
    if (ticket !== historyRevision) return
    blueprintsCache = res.blueprints || []
    if (viewedBlueprint && !blueprintsCache.some(bp => bp.blueprint_id === viewedBlueprint.blueprint_id)) {
      viewedBlueprint = null
      $('studio-history-preview').hidden = true
    }
    Table($('blueprint-rows'), blueprintsCache.length ? blueprintsCache.map(bp => `<tr>
      <td><strong>${esc(bp.title)}</strong><small class="mono">${esc(bp.blueprint_id)}</small></td>
      <td>${esc(BLUEPRINT_KIND_LABEL[bp.kind] || bp.kind)}<small>${bp.compliance_status === 'warning' ? '含合规改写提醒' : '自检未命中'}</small></td>
      <td>${formatTimestamp(bp.created_at)}</td>
      <td><div class="cell-actions"><button type="button" data-open-bp="${esc(bp.blueprint_id)}">查看</button><button type="button" class="danger" data-del-bp="${esc(bp.blueprint_id)}">删除</button></div></td>
    </tr>`).join('') : EmptyState('暂无历史方案。完成选题、拆解或分镜后可在这里查看。', { columns: 4 }))
  }

  $('reload-blueprints')?.addEventListener('click', event => withBusy(event.currentTarget, loadBlueprints))

  const studio = $('view-studio')
  const topicForm = $('studio-topic-form')
  const hookForm = $('studio-hook-form')
  const planForm = $('studio-plan-form')
  const checkForm = $('studio-compliance-form')
  let page = 'topic'
  let topicList = [], chosenTopic = null, hook = null, plan = null
  const revisions = { topic: 0, hook: 0, plan: 0, check: 0 }
  let checkedPlanId = null, checkEdited = false
  let viewedBlueprint = null

  function displayPage(next, focus = true) {
    if (focus && next === 'check' && plan && checkedPlanId !== plan.blueprint_id) {
      revisions.check++
      checkedPlanId = plan.blueprint_id
      checkEdited = false
      checkForm.elements.text.value = (plan.payload.shots || []).flatMap(shot => [shot.voiceover, shot.overlayText].filter(Boolean)).join('\n')
      $('studio-check-context').textContent = `已带入分镜的口播与屏幕文字 · ${plan.title}`
      $('studio-compliance-result').hidden = true
    }
    page = next
    let visible
    for (const panel of studio.querySelectorAll('[data-studio-panel]')) {
      panel.hidden = panel.dataset.studioPanel !== next
      if (!panel.hidden) visible = panel
    }
    for (const button of studio.querySelectorAll('[data-studio-page]')) {
      const destination = button.dataset.studioPage
      if (destination === next) button.setAttribute('aria-current', next === 'history' ? 'page' : 'step')
      else button.removeAttribute('aria-current')
      if (destination === 'plan') button.disabled = !hook && !plan
    }
    if (focus) {
      const title = visible?.querySelector(':scope > :not([hidden]) h2')
      title?.setAttribute('tabindex', '-1')
      title?.focus()
    }
  }

  function loadStudio() {
    if (page === 'history') return loadBlueprints()
  }

  function renderResult(step, bp) {
    const box = $(`studio-${step}-output`)
    box.hidden = !bp
    box.innerHTML = bp ? renderBlueprintDetail(bp) : ''
  }

  function clearPlan() {
    revisions.plan++
    plan = null
    renderResult('plan', null)
    $('studio-plan-next').hidden = true
    if (!checkedPlanId) return
    checkedPlanId = null
    revisions.check++
    if (!checkEdited) checkForm.elements.text.value = ''
    $('studio-check-context').textContent = checkEdited ? '来源分镜已更改，已保留手动编辑的文案。' : '粘贴待发布文案，检查常见风险表达。'
    $('studio-compliance-result').hidden = true
  }

  function clearHook() {
    revisions.hook++
    hook = null
    renderResult('hook', null)
    $('studio-hook-next').hidden = true
    planForm.elements.opening.value = ''
    clearPlan()
    displayPage(page, false)
  }

  function selectSource(topic, workId = topic?.benchmarkWorkId || '') {
    revisions.topic++
    chosenTopic = topic
    clearHook()
    hookForm.elements.workId.value = workId
    hookForm.elements.customCaption.value = topic?.hook3s || ''
    $('studio-topic-context').textContent = topic ? `本次选题 · ${topic.title}` : '从作品库带入对标作品，或粘贴要拆解的文案。'
  }

  function presentTopic(bp) {
    topicList = bp.payload.topics || []
    renderResult('topic', bp)
    if (!topicList.length) announce('当前条件没有备选选题，请调整类目或关键词。')
  }

  function presentHook(bp) {
    hook = bp
    clearPlan()
    renderResult('hook', bp)
    $('studio-hook-next').hidden = false
    $('studio-plan-context').textContent = `来源拆解 · ${bp.title}`
    planForm.hidden = false
    planForm.elements.opening.value = (bp.payload.hookBreakdown?.openingText || bp.payload.workSummary?.caption || '').slice(0, 500)
    displayPage(page, false)
  }

  function presentPlan(bp) {
    plan = bp
    renderResult('plan', bp)
    $('studio-plan-next').hidden = false
    displayPage(page, false)
  }

  async function generateHook() {
    const workId = hookForm.elements.workId.value.trim()
    const customCaption = hookForm.elements.customCaption.value.trim()
    if (!workId && !customCaption) throw new Error('请填写对标作品 ID 或开场文案。')
    const ticket = ++revisions.hook
    const body = { ...(workId && { workId }), ...(customCaption && { customCaption }), ...(chosenTopic?.soyoungSlug && { soyoungSlug: chosenTopic.soyoungSlug }) }
    const { blueprint } = await request('/studio/hook-lab', { method: 'POST', body })
    if (ticket !== revisions.hook) return
    presentHook(blueprint)
    announce('开场拆解已保存，可继续创作分镜。')
  }

  async function openHookForWork(workId) {
    showView('studio', { load: false })
    selectSource(null, workId)
    displayPage('hook')
    await generateHook()
  }

  function onSubmit(form, run) {
    form.addEventListener('submit', event => {
      event.preventDefault()
      withBusy(event.submitter || form.querySelector('button[type="submit"]'), run)
    })
  }

  onSubmit(topicForm, async () => {
    const ticket = ++revisions.topic
    const body = { category: topicForm.elements.category.value, keyword: topicForm.elements.keyword.value.trim() }
    const { blueprint } = await request('/studio/topic-radar', { method: 'POST', body })
    if (ticket === revisions.topic) presentTopic(blueprint)
  })
  onSubmit(hookForm, generateHook)
  onSubmit(planForm, async () => {
    if (!hook) throw new Error('请先生成开场拆解。')
    const ticket = ++revisions.plan
    const body = { sourceHookId: hook.blueprint_id, openingText: planForm.elements.opening.value.trim(), persona: planForm.elements.persona.value }
    try {
      const { blueprint } = await request('/studio/clone-plan', { method: 'POST', body })
      if (ticket === revisions.plan) {
        presentPlan(blueprint)
        announce('分镜脚本已保存，可继续检查口播与屏幕文字。')
      }
    } catch (error) {
      if (error.code === 'source_hook_not_found' && hook?.blueprint_id === body.sourceHookId) {
        clearHook()
        if (page !== 'plan') return
        displayPage('hook')
        throw error
      }
      if (ticket === revisions.plan) throw error
    }
  })
  onSubmit(checkForm, async () => {
    const ticket = ++revisions.check
    const text = checkForm.elements.text.value.trim()
    if (!text) throw new Error('请填写待检查的文案。')
    const result = await request('/studio/compliance-check', { method: 'POST', body: { text } })
    if (ticket !== revisions.check) return
    const box = $('studio-compliance-result')
    const warning = result.status === 'warning'
    box.className = `compliance-box ${warning ? 'warn' : ''}`
    box.innerHTML = `<strong>${warning ? `检出 ${result.hits.length} 处风险表达` : '未发现常见医疗广告违禁词'}</strong>
      ${warning ? `<ul>${result.hits.map(hit => `<li><code>${esc(hit.term)}</code> · ${esc(hit.category)}，建议「${esc(hit.replacement)}」</li>`).join('')}</ul><p>建议改写稿</p><pre>${esc(result.rewrittenText)}</pre>` : ''}
      <small>${esc(result.disclaimer)}</small>`
    box.hidden = false
  })

  hookForm.addEventListener('input', clearHook)
  planForm.addEventListener('input', clearPlan)
  checkForm.addEventListener('input', () => {
    revisions.check++
    checkEdited = true
    $('studio-compliance-result').hidden = true
  })
  topicForm.addEventListener('input', () => {
    revisions.topic++
    if (topicList.length) {
      topicList = []
      renderResult('topic', null)
    }
  })

  function openSaved(bp) {
    if (bp.kind === 'topic_radar') {
      selectSource(null)
      topicForm.elements.category.value = bp.payload.filters?.category || 'all'
      topicForm.elements.keyword.value = bp.payload.filters?.keyword || ''
      presentTopic(bp)
      displayPage('topic')
    } else if (bp.kind === 'hook_lab') {
      const source = bp.soyoung_slug ? { soyoungSlug: bp.soyoung_slug, title: bp.payload.matchedSoyoung?.name || bp.title } : null
      selectSource(source, bp.work_id || '')
      hookForm.elements.customCaption.value = bp.payload.workSummary?.caption || ''
      presentHook(bp)
      displayPage('hook')
    } else if (bp.kind === 'clone_plan') {
      selectSource(null)
      planForm.hidden = true
      presentPlan(bp)
      displayPage('plan')
    }
  }

  studio.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    if (button.dataset.studioPage) {
      displayPage(button.dataset.studioPage)
      if (page === 'history') withBusy(button, loadStudio)
    } else if (button.hasAttribute('data-use-topic')) {
      const topic = topicList[Number(button.dataset.useTopic)]
      if (topic) {
        selectSource(topic)
        displayPage('hook')
      }
    } else if (button.hasAttribute('data-use-opening')) {
      const opening = hook?.payload.rewriteHooks?.[Number(button.dataset.useOpening)]
      if (opening) {
        clearPlan()
        planForm.elements.opening.value = opening.slice(0, 500)
        displayPage('plan')
      }
    } else if (button.dataset.openBp) {
      const bp = blueprintsCache.find(item => item.blueprint_id === button.dataset.openBp)
      if (bp) {
        viewedBlueprint = bp
        $('studio-history-detail').innerHTML = renderBlueprintDetail(bp, { interactive: false })
        $('studio-history-preview').hidden = false
        $('studio-history-preview').scrollIntoView({ block: 'nearest' })
      }
    } else if (button.id === 'studio-resume-saved' && viewedBlueprint) {
      openSaved(viewedBlueprint)

    } else if (button.dataset.delBp) {
      withBusy(button, async () => {
        const id = button.dataset.delBp
        await request(`/studio/blueprints/${encodeURIComponent(id)}`, { method: 'DELETE' })
        if (viewedBlueprint?.blueprint_id === id) {
          viewedBlueprint = null
          $('studio-history-preview').hidden = true
        }
        if (hook?.blueprint_id === id) clearHook()
        if (plan?.blueprint_id === id) { clearPlan(); displayPage(page, false) }
        await loadBlueprints()
      })

    }
  })

  return { loadStudio, openHookForWork }
}
