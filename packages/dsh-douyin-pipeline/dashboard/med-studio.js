import { escapeHtml as esc } from './report-view.js'
import { EmptyState, Table, Badge, formatTimestamp } from './components.js'

const $ = id => document.getElementById(id)
const API = '/douyin-pipeline/api'
const num = value => value == null ? '未获取' : Number(value).toLocaleString('zh-CN')
const bytesText = bytes => bytes == null ? '—' : bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`

const BLUEPRINT_KIND_LABEL = {
  hook_lab: 'Hook-Lab 拆解',
  topic_radar: '热点选题雷达',
  clone_plan: '合规克隆分镜',
}

// 与 components.js 的徽标语义一致：info = 进行中，ok = 正常完成，bad = 失败。
const DOWNLOAD_STATUS_BADGE = {
  queued: ['排队中', 'neutral'],
  running: ['下载中', 'info'],
  completed: ['已完成', 'ok'],
  failed: ['失败', 'bad'],
}

function renderStatusBadge(status) {
  const [label, tone] = DOWNLOAD_STATUS_BADGE[status] || [status, 'neutral']
  return `<span class="badge ${tone}">${esc(label)}</span>`
}

function renderBlueprintDetail(bp) {
  const p = bp?.payload || {}
  const compliance = p.compliance || {}
  const complianceHtml = `<div class="compliance-box ${compliance.status === 'warning' ? 'warn' : ''}"><strong>医疗广告合规状态：${compliance.status === 'warning' ? `发现 ${compliance.hits?.length || 0} 处风险词（已自动提供替换建议）` : '暂未命中高风险违禁词'}</strong>${compliance.hits?.length ? `<ul>${compliance.hits.map(h => `<li><code>${esc(h.term)}</code>（${esc(h.category)}）→ 建议替换为「${esc(h.replacement)}」</li>`).join('')}</ul>` : ''}</div>`

  if (bp.kind === 'topic_radar') {
    const rows = (p.topics || []).map(t => `<tr><td><strong>#${t.rank} ${esc(t.title)}</strong><small>${esc(t.category)} · ${esc(t.targetProject)} · 推荐分 ${t.potentialScore}</small></td><td><p>${esc(t.hook3s)}</p><small>痛点：${esc(t.audiencePain)} · 角度：${esc(t.contentAngle)}</small></td><td>${esc(t.ctaDesign)}</td></tr>`).join('')
    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div></div>${complianceHtml}<div class="table-wrap"><table><thead><tr><th>选题标题</th><th>黄金3秒 Hook 与切入点</th><th>合规 CTA</th></tr></thead><tbody>${rows}</tbody></table></div>`
  }

  if (bp.kind === 'hook_lab') {
    const hb = p.hookBreakdown || {}
    const ws = p.workSummary || {}
    const stats = ws.stats || {}
    const steps = (p.scriptStructure || []).map(s => `<tr><td><strong>${esc(s.phase)}</strong></td><td>${esc(s.goal)}</td><td>${esc(s.detail)}</td></tr>`).join('')
    const hooks = (p.rewriteHooks || []).map(h => `<li>${esc(h)}</li>`).join('')
    const pains = (p.audienceInsights?.topPainBuckets || []).map(b => `<span class="tag">${esc(b.label)} (${b.count})</span>`).join('')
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

export function createMedStudio({ request, withBusy, announce, reportError, showView }) {
  let soyoungItems = []
  let downloadsCache = []
  let blueprintsCache = []
  let credentialGate = null
  const selectedSlugs = new Set()

  function renderCredentialGate(gate) {
    if (!gate) return ''
    const title = gate.ready ? '证照清单已齐，可导出可发布文案' : '证照清单未齐，仅可保存草稿'
    return `<div class="compliance-box${gate.ready ? '' : ' warn'}" data-credential-gate="${gate.ready ? 'ready' : 'blocked'}"><strong>${esc(title)}</strong><p>${esc(gate.message || '')}</p></div>`
  }

  function renderPublishFooter(bp) {
    const ready = bp.publication_status === 'publish_ready'
    return `<div class="card-actions"><span class="badge ${ready ? 'ok' : 'neutral'}" data-publication>${ready ? '可发布文案' : '草稿'}</span><button type="button" class="button" data-export-bp="${esc(bp.blueprint_id)}">导出可发布文案</button></div>${renderCredentialGate(credentialGate)}<pre class="export-copy" data-export-copy hidden aria-label="可发布文案"></pre>`
  }

  function applyCredentialForm(profile) {
    const form = $('studio-credentials-form')
    credentialGate = profile?.gate || null
    if (form) {
      form.elements.institutionLicense.value = profile?.institutionLicense || ''
      form.elements.physicianQualification.value = profile?.physicianQualification || ''
      form.elements.adReviewCertificate.value = profile?.adReviewCertificate || ''
    }
    const box = $('studio-credential-status')
    if (!box) return
    if (!credentialGate) {
      box.hidden = true
      box.replaceChildren()
      return
    }
    box.className = `compliance-box${credentialGate.ready ? '' : ' warn'}`
    box.dataset.credentialGate = credentialGate.ready ? 'ready' : 'blocked'
    box.hidden = false
    const title = credentialGate.ready ? '证照清单已齐，可导出可发布文案' : '证照清单未齐，仅可保存草稿'
    box.innerHTML = `<strong>${esc(title)}</strong><p>${esc(credentialGate.message || '')}</p>`
  }

  async function loadCredentials() {
    applyCredentialForm(await request('/studio/credentials'))
  }

  async function loadSoyoung() {
    const form = $('soyoung-filter')
    const values = Object.fromEntries([...new FormData(form)].filter(([, v]) => String(v).trim() !== '').map(([k, v]) => [k, String(v).trim()]))
    const qs = new URLSearchParams(values).toString()
    const result = await request(`/soyoung/items${qs ? `?${qs}` : ''}`)
    soyoungItems = result.items || []
    $('soyoung-summary').textContent = `共匹配 ${soyoungItems.length} 个医美项目/产品词条（已勾选 ${selectedSlugs.size} 个）`
    Table($('soyoung-rows'), soyoungItems.length ? soyoungItems.map(item => {
      const checked = selectedSlugs.has(item.slug) ? 'checked' : ''
      const words = item.fission_keywords || item.search_keywords || []
      return `<tr>
        <td><label class="check-hit"><input type="checkbox" data-soyoung-check="${esc(item.slug)}" aria-label="选择 ${esc(item.name)}" ${checked}></label></td>
        <td><strong>${esc(item.name)}</strong><small>${item.kind === 'product' ? '医美产品' : '医美项目'} · ${esc(item.origin)}</small>${item.summary ? `<p class="helper clamp-2" title="${esc(item.summary)}">${esc(item.summary)}</p>` : ''}</td>
        <td>${Badge(item.category)}<small>${esc((item.brands || []).join(' / ') || '通用项目')}</small></td>
        <td><div class="tags">${(item.pain_points || []).map(p => `<span class="tag">${esc(p)}</span>`).join('')}</div></td>
        <td><div class="tags">${words.slice(0, 5).map(w => `<span class="tag">${esc(w)}</span>`).join('')}</div></td>
        <td><div class="cell-actions"><button type="button" data-soyoung-seed-one="${esc(item.slug)}">裂变入库</button><button type="button" data-soyoung-search-one="${esc(item.slug)}">立即搜抖音</button></div></td>
      </tr>`
    }).join('') : EmptyState('未匹配到医美词条，请放宽筛选或解析新氧页面。', { columns: 6 }))
  }

  async function loadBlueprints() {
    const res = await request('/studio/blueprints?limit=30')
    blueprintsCache = res.blueprints || []
    Table($('blueprint-rows'), blueprintsCache.length ? blueprintsCache.map(bp => `<tr>
      <td><strong>${esc(bp.title)}</strong><small class="mono">${esc(bp.blueprint_id)}</small></td>
      <td>${esc(BLUEPRINT_KIND_LABEL[bp.kind] || bp.kind)}<small>${bp.publication_status === 'publish_ready' ? '可发布文案' : '草稿'} · ${bp.compliance_status === 'warning' ? '含合规改写提醒' : '合规通过'}</small></td>
      <td>${formatTimestamp(bp.created_at)}</td>
      <td><div class="cell-actions"><button type="button" data-open-bp="${esc(bp.blueprint_id)}">查看</button><button type="button" class="danger" data-del-bp="${esc(bp.blueprint_id)}">删除</button></div></td>
    </tr>`).join('') : EmptyState('暂无 AI 拆解或选题蓝图，点击上方表单立即生成。', { columns: 4 }))
  }

  async function loadDownloads() {
    const res = await request('/downloads?limit=30')
    downloadsCache = res.downloads || []
    Table($('download-rows'), downloadsCache.length ? downloadsCache.map(dl => `<tr>
      <td><strong>${esc(dl.work_id || dl.file_name || '媒体下载')}</strong><small>${esc(dl.channel)} · ${esc(dl.file_name || dl.source_url)}</small>${dl.error ? `<small class="reason">${esc(dl.error)}</small>` : ''}</td>
      <td>${renderStatusBadge(dl.status)}<small>${bytesText(dl.bytes)}</small></td>
      <td><div class="cell-actions">${dl.status === 'completed' ? `<a class="button" href="${API}/downloads/${encodeURIComponent(dl.download_id)}/file" download>导出文件 ↓</a>` : ''}<button type="button" class="danger" data-del-dl="${esc(dl.download_id)}">删除</button></div></td>
    </tr>`).join('') : EmptyState('暂无下载任务。可在作品列表点击“下载素材”或上方粘贴链接。', { columns: 3 }))
  }

  async function loadStudio() {
    await Promise.all([loadBlueprints(), loadDownloads(), loadCredentials()])
  }

  function showBlueprint(bp) {
    const box = $('studio-output')
    box.innerHTML = renderBlueprintDetail(bp) + renderPublishFooter(bp)
    box.hidden = false
    box.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }

  async function triggerDownload({ workId, url }) {
    const res = await request('/downloads', {
      method: 'POST',
      body: { ...(workId ? { workId } : {}), ...(url ? { url } : {}), channel: 'auto' },
    })
    announce(`已提交无水印素材下载任务（${res.download?.download_id}），正在后台排队拉取。`)
    await loadDownloads()
  }

  async function openHookForWork(workId) {
    showView('studio', false)
    const form = $('studio-hook-form')
    form.elements.workId.value = workId
    form.elements.customCaption.value = ''
    await loadStudio()
    const res = await request('/studio/hook-lab', { method: 'POST', body: { workId } })
    showBlueprint(res.blueprint)
    await loadBlueprints()
    announce(`已完成作品 ${workId} 的 Hook-Lab 拆解。`)
  }

  $('soyoung-filter')?.addEventListener('submit', event => {
    event.preventDefault()
    withBusy(event.submitter, loadSoyoung)
  })

  $('soyoung-parse-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const payload = {
        url: form.elements.url.value.trim() || undefined,
        text: form.elements.text.value.trim() || undefined,
        kind: form.elements.kind.value,
        category: form.elements.category.value,
      }
      const res = await request('/soyoung/parse', { method: 'POST', body: payload })
      announce(`已解析并收录医美词条「${res.item?.name}」。`)
      form.reset()
      await loadSoyoung()
    })
  })

  $('redfox-search-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const res = await request('/redfox/search', {
        method: 'POST',
        body: {
          keyword: form.elements.keyword.value.trim(),
          mode: form.elements.mode.value,
          sortType: Number(form.elements.sortType.value),
          confirmMetered: form.elements.confirmMetered.checked,
        },
      })
      announce(`RedFox 已入库 ${res.kept} 条热门作品（模式：${res.mode}，不含评论）。请到作品库查看。`)
    })
  })

  $('soyoung-select-all')?.addEventListener('change', event => {
    const checked = event.currentTarget.checked
    for (const item of soyoungItems) {
      if (checked) selectedSlugs.add(item.slug)
      else selectedSlugs.delete(item.slug)
    }
    loadSoyoung().catch(reportError)
  })

  async function seedSelected(autoSearch) {
    if (!selectedSlugs.size) throw new Error('请先勾选至少一个新氧医美项目或产品词条。')
    const res = await request('/soyoung/seed-keywords', {
      method: 'POST',
      body: { slugs: [...selectedSlugs], autoSearch },
    })
    announce(autoSearch
      ? `已将 ${res.insertedCount} 个裂变词入库，并提交 ${res.search?.jobs?.length || 0} 个抖音关键词搜索任务。`
      : `已将 ${res.insertedCount} 个新氧裂变搜索词写入关键词配置。`)
    if (autoSearch) showView('tasks')
  }

  $('soyoung-seed-only')?.addEventListener('click', event => withBusy(event.currentTarget, () => seedSelected(false)))
  $('soyoung-seed-search')?.addEventListener('click', event => withBusy(event.currentTarget, () => seedSelected(true)))

  $('studio-credentials-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const profile = await request('/studio/credentials', {
        method: 'POST',
        body: {
          institutionLicense: form.elements.institutionLicense.value,
          physicianQualification: form.elements.physicianQualification.value,
          adReviewCertificate: form.elements.adReviewCertificate.value,
        },
      })
      applyCredentialForm(profile)
      await loadBlueprints()
      announce(profile.gate?.ready ? '证照信息已保存，可以导出可发布文案。系统不核验真伪。' : '证照信息已保存。尚未齐备，当前只能保存草稿。')
    })
  })

  $('studio-topic-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const res = await request('/studio/topic-radar', {
        method: 'POST',
        body: {
          category: form.elements.category.value,
          ...(form.elements.keyword.value.trim() ? { keyword: form.elements.keyword.value.trim() } : {}),
        },
      })
      showBlueprint(res.blueprint)
      await loadBlueprints()
      announce('已生成医美热点选题雷达方案。')
    })
  })

  $('studio-hook-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const workId = form.elements.workId.value.trim()
      const customCaption = form.elements.customCaption.value.trim()
      const res = await request('/studio/hook-lab', {
        method: 'POST',
        body: { ...(workId ? { workId } : {}), ...(customCaption ? { customCaption } : {}) },
      })
      showBlueprint(res.blueprint)
      await loadBlueprints()
      announce('Hook-Lab 爆款拆解已完成。')
    })
  })

  $('studio-clone-btn')?.addEventListener('click', event => {
    const form = $('studio-hook-form')
    withBusy(event.currentTarget, async () => {
      const workId = form.elements.workId.value.trim()
      const persona = form.elements.persona.value
      const res = await request('/studio/clone-plan', {
        method: 'POST',
        body: { ...(workId ? { workId } : {}), persona },
      })
      showBlueprint(res.blueprint)
      await loadBlueprints()
      announce('已生成合规克隆分镜方案。')
    })
  })

  $('studio-compliance-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const res = await request('/studio/compliance-check', {
        method: 'POST',
        body: { text: form.elements.text.value },
      })
      const box = $('studio-compliance-result')
      box.className = `compliance-box ${res.status === 'warning' ? 'warn' : ''}`
      box.innerHTML = `<strong>${res.status === 'warning' ? `检出 ${res.hits.length} 处高风险表达（风险分 ${res.riskScore}）` : '未发现常见医疗广告违禁词'}</strong>
        ${res.hits.length ? `<ul>${res.hits.map(h => `<li><code>${esc(h.term)}</code> [${esc(h.category)}] → 建议「${esc(h.replacement)}」</li>`).join('')}</ul><p><strong>建议改写稿：</strong></p><pre>${esc(res.rewrittenText)}</pre>` : ''}
        <small>${esc(res.disclaimer)}</small>`
      box.hidden = false
    })
  })

  $('download-url-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const target = form.elements.target.value.trim()
      await triggerDownload(/^\d{5,30}$/.test(target) ? { workId: target } : { url: target })
      form.reset()
    })
  })

  $('reload-blueprints')?.addEventListener('click', event => withBusy(event.currentTarget, loadBlueprints))
  $('reload-downloads')?.addEventListener('click', event => withBusy(event.currentTarget, loadDownloads))

  document.addEventListener('change', event => {
    const check = event.target.closest('input[data-soyoung-check]')
    if (!check) return
    const slug = check.dataset.soyoungCheck
    if (check.checked) selectedSlugs.add(slug)
    else selectedSlugs.delete(slug)
    $('soyoung-summary').textContent = `共匹配 ${soyoungItems.length} 个医美项目/产品词条（已勾选 ${selectedSlugs.size} 个）`
  })

  document.addEventListener('click', event => {
    const btn = event.target.closest('button[data-soyoung-seed-one],button[data-soyoung-search-one],button[data-open-bp],button[data-del-bp],button[data-del-dl],button[data-export-bp]')
    if (!btn) return
    if (btn.dataset.soyoungSeedOne) {
      return withBusy(btn, async () => {
        const res = await request('/soyoung/seed-keywords', { method: 'POST', body: { slugs: [btn.dataset.soyoungSeedOne], autoSearch: false } })
        announce(`已写入 ${res.insertedCount} 个新氧搜索词到关键词配置。`)
      })
    }
    if (btn.dataset.soyoungSearchOne) {
      return withBusy(btn, async () => {
        const res = await request('/soyoung/seed-keywords', { method: 'POST', body: { slugs: [btn.dataset.soyoungSearchOne], autoSearch: true } })
        announce(`已写入 ${res.insertedCount} 个词条并提交 ${res.search?.jobs?.length || 0} 个抖音搜索任务。`)
        showView('tasks')
      })
    }
    if (btn.dataset.exportBp) {
      return withBusy(btn, async () => {
        const box = $('studio-output')
        try {
          const res = await request(`/studio/blueprints/${encodeURIComponent(btn.dataset.exportBp)}/export`, { method: 'POST', body: {} })
          const copy = box?.querySelector('[data-export-copy]')
          if (copy) {
            copy.hidden = false
            copy.textContent = res.copy?.text || ''
          }
          const badge = box?.querySelector('[data-publication]')
          if (badge) {
            badge.className = 'badge ok'
            badge.textContent = '可发布文案'
          }
          announce('已导出可发布文案。画面请使用本机构自有或已授权素材。证照编号未经政府部门核验。')
        } finally {
          await loadBlueprints()
        }
      })
    }
    if (btn.dataset.openBp) {
      const bp = blueprintsCache.find(item => item.blueprint_id === btn.dataset.openBp)
      if (bp) showBlueprint(bp)
      else withBusy(btn, async () => showBlueprint((await request(`/studio/blueprints/${encodeURIComponent(btn.dataset.openBp)}`)).blueprint))
      return
    }
    if (btn.dataset.delBp) {
      return withBusy(btn, async () => {
        await request(`/studio/blueprints/${encodeURIComponent(btn.dataset.delBp)}`, { method: 'DELETE' })
        announce('已删除该 AI 拆解蓝图。')
        await loadBlueprints()
      })
    }
    if (btn.dataset.delDl) {
      return withBusy(btn, async () => {
        await request(`/downloads/${encodeURIComponent(btn.dataset.delDl)}`, { method: 'DELETE' })
        announce('已删除该条下载记录及本地文件。')
        await loadDownloads()
      })
    }
  })

  return {
    loadSoyoung,
    loadStudio,
    loadDownloads,
    hasActiveDownloads: () => downloadsCache.some(d => ['queued', 'running'].includes(d.status)),
    triggerDownload,
    openHookForWork,
  }
}
