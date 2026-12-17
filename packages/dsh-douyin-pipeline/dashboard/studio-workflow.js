import { escapeHtml as esc, renderPager, bindPager } from './report-view.js'
import { EmptyState, LoadingState, Table, formatTimestamp } from './components.js'

const $ = id => document.getElementById(id)
const num = value => value == null ? '未获取' : Number(value).toLocaleString('zh-CN')
const pct = value => value == null ? '未获取' : `${(Number(value) * 100).toFixed(1)}%`

const BLUEPRINT_KIND_LABEL = {
  hook_lab: 'Hook-Lab 拆解',
  topic_radar: '热点选题雷达',
  benchmark_compare: '多标杆横向对照',
  clone_plan: '合规克隆分镜',
}

const ASSET_SOURCE_LABEL = { own_finished: '本账号成片', authorized_grant: '已获授权素材' }
const ASSET_AUTH_BADGE = { pending: ['待确认', 'neutral'], authorized: ['已授权可复用', 'ok'], revoked: ['已撤回', 'bad'] }
const EXPORTABLE_KINDS = new Set(['clone_plan', 'hook_lab', 'topic_radar'])

function metricSvgBar(label, value, max = 100, display = null) {
  const numeric = Number.isFinite(Number(value)) ? Math.max(0, Math.min(max, Number(value))) : 0
  const widthPct = max > 0 ? Math.round((numeric / max) * 100) : 0
  const textVal = display !== null ? display : (value == null ? '—' : String(value))
  return `<div class="metric-svg-row">
    <span class="metric-svg-label">${esc(label)}</span>
    <svg class="metric-svg" viewBox="0 0 100 6" role="img" aria-label="${esc(label)} ${widthPct}%">
      <rect class="metric-svg-bg" width="100" height="6" rx="3"/>
      <rect class="metric-svg-fg" width="${widthPct}" height="6" rx="3"/>
    </svg>
    <span class="metric-svg-val">${esc(textVal)}</span>
  </div>`
}

function cloneTimelineSvg(shots) {
  const list = Array.isArray(shots) ? shots : []
  if (!list.length) return ''
  const total = Math.max(1, Number(list.at(-1)?.endSec) || 48)
  const rects = list.map((s, idx) => {
    const start = Number(s.startSec ?? idx * 9)
    const end = Number(s.endSec ?? (idx + 1) * 9)
    const x = Math.round((start / total) * 480)
    const w = Math.max(12, Math.round(((end - start) / total) * 480))
    const tone = idx === 0 ? 'rhythm-hook' : idx % 2 === 1 ? 'rhythm-odd' : 'rhythm-even'
    return `<rect x="${x}" y="4" width="${w}" height="14" rx="2" class="rhythm-seg ${tone}"><title>${esc(s.timeRange)} ${esc(s.beatLabel || '')}</title></rect>`
  }).join('')
  return `<div class="rhythm-card">
    <div class="rhythm-head"><h3>48s 五段节拍结构图</h3><div class="rhythm-stats">${list.map(s => `<span class="tag">${esc(s.timeRange)} ${esc((s.beatLabel || '').replace(/^\d+\s*·\s*/, ''))}</span>`).join('')}</div></div>
    <svg class="rhythm-svg" viewBox="0 0 480 22" role="img" aria-label="48 秒五段节拍比例图">${rects}</svg>
  </div>`
}

export function renderBlueprintDetail(bp, { interactive = true } = {}) {
  const p = bp?.payload || {}
  const compliance = p.compliance || {}
  const exportHref = bp?.blueprint_id ? `/douyin-pipeline/api/studio/blueprints/${encodeURIComponent(bp.blueprint_id)}/export.html` : ''
  const exportAction = exportHref ? `<a class="button" href="${esc(exportHref)}" download>导出离线 SOP (.html)</a>` : ''
  const complianceHtml = `<div class="compliance-box ${compliance.status === 'warning' ? 'warn' : ''}"><strong>医疗广告合规状态：${compliance.status === 'warning' ? `发现 ${compliance.hits?.length || 0} 处风险词（已自动提供替换建议）` : '暂未命中高风险违禁词'}</strong>${compliance.hits?.length ? `<ul>${compliance.hits.map(h => `<li><code>${esc(h.term)}</code>（${esc(h.category)}）→ 建议替换为「${esc(h.replacement)}」</li>`).join('')}</ul>` : ''}</div>`

  if (bp.kind === 'topic_radar') {
    const rows = (p.topics || []).map((t, i) => `<tr><td><strong>#${esc(t.rank)} ${esc(t.title)}</strong><small>${esc(t.category)} · ${esc(t.targetProject)} · 推荐分 ${esc(t.potentialScore)}</small></td><td><p>${esc(t.hook3s)}</p><small>痛点：${esc(t.audiencePain)} · 角度：${esc(t.contentAngle)}</small></td><td>${esc(t.ctaDesign)}</td>${interactive ? `<td><button type="button" data-use-topic="${i}">用此选题拆解</button></td>` : ''}</tr>`).join('')
    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div><div class="cell-actions">${exportAction}</div></div>${complianceHtml}<div class="table-wrap"><table><thead><tr><th>选题标题</th><th>黄金3秒 Hook 与切入点</th><th>合规 CTA</th>${interactive ? '<th>操作</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`
  }

  if (bp.kind === 'benchmark_compare') {
    const items = Array.isArray(p.items) ? p.items : []
    const directions = Array.isArray(p.cloneDirections) ? p.cloneDirections : []
    const topItem = items.find(i => i.isRecommended) || items[0]
    const cardsHtml = items.map(item => {
      const frameOk = item.rhythm?.breakdownId && item.rhythm?.coverFrame && /^frame-\d{3}\.jpg$/i.test(item.rhythm.coverFrame)
      const thumbSrc = frameOk ? `/douyin-pipeline/api/breakdowns/${encodeURIComponent(item.rhythm.breakdownId)}/assets/${encodeURIComponent(item.rhythm.coverFrame)}` : ''
      const tone = item.verdictCode === 'avoid' ? 'bad' : item.verdictCode === 'worth' ? 'ok' : 'info'
      return `<article class="bench-card ${item.isRecommended ? 'is-recommended' : ''}">
        <div class="bench-head">
          <div>
            <strong>#${esc(item.aweme_id)} · ${esc(item.author)}</strong>
            <div class="tags">
              ${item.isRecommended ? '<span class="badge ok">首选对标母版</span>' : ''}
              <span class="badge ${tone}">${esc(item.verdict)}</span>
              <span class="tag">${esc(item.hookType)}</span>
            </div>
          </div>
          <span class="bench-score">${esc(item.benchmarkScore)}<small>分</small></span>
        </div>
        ${thumbSrc ? `<img class="bench-thumb" loading="lazy" src="${esc(thumbSrc)}" alt="作品 #${esc(item.aweme_id)} 首镜关键帧">` : ''}
        <p class="bench-caption">${esc(item.caption)}</p>
        <div class="bench-stats">
          <span>赞 ${num(item.stats?.digg_count)}</span>
          <span>藏赞比 ${pct(item.ratios?.collectRatio)}</span>
          <span>评赞比 ${pct(item.ratios?.commentRatio)}</span>
          <span>${item.rhythm?.avgShotSeconds ? `${item.rhythm.shotCount} 镜 · ${item.rhythm.avgShotSeconds}s/镜` : '未抽帧'}</span>
        </div>
        <div class="bench-bars">
          ${metricSvgBar('综合对标分', item.benchmarkScore, 100, `${item.benchmarkScore}`)}
          ${metricSvgBar('内容爆款率', item.viralRate?.score, 100, item.viralRate?.score == null ? '待评估' : `${item.viralRate.score}`)}
          ${metricSvgBar('藏赞干货度', item.ratios?.collectRatio != null ? Math.min(100, Math.round(item.ratios.collectRatio * 200)) : null, 100, pct(item.ratios?.collectRatio))}
          ${metricSvgBar('评赞讨论度', item.ratios?.commentRatio != null ? Math.min(100, Math.round(item.ratios.commentRatio * 400)) : null, 100, pct(item.ratios?.commentRatio))}
        </div>
        <div class="scope-note"><strong>换主角测试：${item.protagonistSwap?.passed ? '通过' : '不建议'}</strong><p>${esc(item.protagonistSwap?.reason || '')}</p></div>
      </article>`
    }).join('')

    const dirHtml = directions.map((d, idx) => `<article class="dir-card">
      <div class="tags"><span class="badge info">${esc(d.personaLabel)}</span><span class="tag">${esc(d.targetPacing)}</span></div>
      <h3>${esc(d.title)}</h3>
      <div class="tags">${(d.techniques || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <p><strong>开场 Hook：</strong>${esc(d.openingHook)}</p>
      <p><strong>切入策略：</strong>${esc(d.angle)}</p>
      <small class="helper">${esc(d.complianceNote)}</small>
      ${interactive ? `<div class="card-actions"><button type="button" data-use-direction="${idx}">按此方向生成双栏分镜</button></div>` : ''}
    </article>`).join('')

    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div><div class="cell-actions">${exportAction}</div></div>
      ${complianceHtml}
      <div class="scope-note"><strong>横向对照总结</strong><p>${esc(p.comparisonSummary || '')}</p></div>
      <div class="bench-grid">${cardsHtml}</div>
      ${topItem ? `<div class="bench-split">
        <div class="scope-note"><strong>首选标杆 · 借什么（结构）</strong><ul>${(topItem.borrowStructure || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div class="scope-note"><strong>换什么（医美合规内容）</strong><ul>${(topItem.replaceContent || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div class="scope-note"><strong>借不走的（原片专属条件）</strong><ul>${(topItem.nonTransferable || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
      </div>` : ''}
      <h3>三大差异化医美克隆方向（二创 8 手法叠加）</h3>
      <div class="dir-grid">${dirHtml}</div>`
  }

  if (bp.kind === 'hook_lab') {
    const hb = p.hookBreakdown || {}
    const ws = p.workSummary || {}
    const stats = ws.stats || {}
    const steps = (p.scriptStructure || []).map(s => `<tr><td><strong>${esc(s.phase)}</strong></td><td>${esc(s.goal)}</td><td>${esc(s.detail)}</td></tr>`).join('')
    const hooks = (p.rewriteHooks || []).map((h, i) => `<li>${esc(h)}${interactive ? ` <button type="button" data-use-opening="${i}">用此开场创作分镜</button>` : ''}</li>`).join('')
    const pains = (p.audienceInsights?.topPainBuckets || []).map(b => `<span class="tag">${esc(b.label)} (${esc(b.count)})</span>`).join('')
    return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div><div class="cell-actions">${exportAction}</div></div>
      ${ws.aweme_id ? `<p>对标作者：<strong>${esc(ws.author)}</strong> · 赞 ${num(stats.digg_count)} / 评 ${num(stats.comment_count)} / 藏 ${num(stats.collect_count)} / 分享 ${num(stats.share_count)}</p>` : ''}
      ${complianceHtml}
      <div class="scope-note"><strong>Hook 模型：${esc(hb.hookType || '待识别')}</strong><p>开头原句：${esc(hb.openingText || '')}</p><p>心理学机制：${esc(hb.psychology || '')}</p><p>流量信号：${esc((hb.viralSignals || []).join('；'))}</p></div>
      ${pains ? `<div class="tags">${pains}</div>` : ''}
      <h3>四段式叙事结构逆向</h3><div class="table-wrap"><table><thead><tr><th>阶段</th><th>核心目标</th><th>拆解洞察</th></tr></thead><tbody>${steps}</tbody></table></div>
      <h3>5 条医美垂类黄金 3 秒改写钩子</h3><ol>${hooks}</ol>`
  }

  const wb = p.worthBenchmarking || {}
  const shots = (p.shots || []).map(s => {
    const ref = s.originalRef || {}
    const frameUrl = ref.breakdownId && ref.frame && /^frame-\d{3}\.jpg$/i.test(ref.frame)
      ? `/douyin-pipeline/api/breakdowns/${encodeURIComponent(ref.breakdownId)}/assets/${encodeURIComponent(ref.frame)}`
      : ''
    return `<tr>
      <td><strong>${esc(s.timeRange)}</strong><small>${esc(s.beatLabel || '')}</small></td>
      <td class="shot-ref-cell">${frameUrl ? `<img class="ref-thumb" loading="lazy" src="${esc(frameUrl)}" alt="原片参考帧">` : ''}<div><strong>原片 ${esc(ref.timeRange || s.timeRange)}</strong><small>${esc(ref.editingNote || '')}</small><p>${esc(ref.visualSummary || '')}</p></div></td>
      <td><p><strong>画面：</strong>${esc(s.visual)}</p><p><strong>口播：</strong>${esc(s.voiceover)}</p><div class="tags"><span class="tag">花字：${esc(s.overlayText)}</span>${(s.remixTechniques || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div><small class="mono">${s.assetId ? `镜号素材 ${esc(s.assetId)}` : '未挂本账号素材'}</small></td>
    </tr>`
  }).join('')
  const follow = (p.followUpTopics || []).map(f => `<li>${esc(f)}</li>`).join('')
  const refs = (p.referencedAssets || []).map(asset => `<li>${esc(asset.title)} · ${esc(ASSET_SOURCE_LABEL[asset.source] || asset.source)} · ${esc(asset.authorization_status)}${asset.soyoung_slug ? ` · ${esc(asset.soyoung_slug)}` : ''}${asset.file_name ? ` · ${esc(asset.file_name)}` : ''}</li>`).join('')
  return `<div class="card-heading"><div><h2>${esc(bp.title)}</h2><small class="mono">${esc(bp.blueprint_id)}</small></div><div class="cell-actions">${exportAction}</div></div>
    <p>人设：<strong>${esc(p.persona?.label || '')}</strong> · ${esc(p.persona?.tone || '')}</p>
    ${complianceHtml}
    ${cloneTimelineSvg(p.shots)}
    <div class="matrix-columns">
      <div class="scope-note"><strong>借用结构（可复用）</strong><ul>${(wb.borrowStructure || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div class="scope-note"><strong>替换内容（严禁搬运）</strong><ul>${(wb.replaceContent || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
    </div>
    <h3>原片参考 vs 我方医美合规 · 双栏可视化分镜表</h3>
    <div class="table-wrap"><table class="dual-storyboard"><thead><tr><th>时间轴 / 节拍</th><th>原片参考（仅借节奏）</th><th>我方原创合规分镜</th></tr></thead><tbody>${shots}</tbody></table></div>
    ${refs ? `<h3>本镜引用素材</h3><ul class="helper">${refs}</ul>` : ''}
    <h3>系列化续集选题</h3><ol>${follow}</ol>
    <div class="scope-note"><strong>DSH 对话助手精修提示词（可复制发给左侧 AI 对话框）</strong><p>${esc(p.agentDeepPrompt || '')}</p></div>`
}

export function createStudioWorkflow({ request, withBusy, announce, reportError, showView }) {
  let blueprintsCache = []
  let historyRevision = 0
  let historyOffset = 0
  let historyTotal = 0
  const historyPerPage = 15
  let candidateWorks = []
  let breakdownWorkIds = new Set()
  const selectedBenchmarkIds = new Set()
  let projectItems = []
  const selectedAssetIds = new Set()

  function renderPublishFooter(bp) {
    if (!EXPORTABLE_KINDS.has(bp?.kind)) return ''
    const ready = bp.publication_status === 'publish_ready'
    return `<div class="card-actions"><span class="badge ${ready ? 'ok' : 'neutral'}" data-publication>${ready ? '可发布文案' : '草稿'}</span><button type="button" class="button" data-export-bp="${esc(bp.blueprint_id)}">导出可发布文案</button></div><pre class="export-copy" data-export-copy hidden aria-label="可发布文案"></pre>`
  }

  function projectOptions(asset, selected = '') {
    const options = ['<option value="">暂不关联</option>', ...projectItems.map(item => `<option value="${esc(item.slug)}"${item.slug === selected ? ' selected' : ''}>${esc(item.name)}</option>`)]
    if (asset?.soyoung_slug && !projectItems.some(item => item.slug === asset.soyoung_slug)) {
      options.push(`<option value="${esc(asset.soyoung_slug)}" selected>${esc(asset.soyoung_slug)}（未入库）</option>`)
    }
    return options.join('')
  }

  async function loadAssets() {
    try {
      const [assetsRes, itemsRes] = await Promise.all([
        request('/assets?limit=200'),
        request('/soyoung/items?kind=project&limit=200'),
      ])
      projectItems = itemsRes.items || []
      const usable = asset => asset.authorization_status === 'authorized'
      Table($('asset-rows'), (assetsRes.assets || []).length ? (assetsRes.assets || []).map(asset => {
        const [authLabel, authTone] = ASSET_AUTH_BADGE[asset.authorization_status] || [asset.authorization_status, 'neutral']
        const checked = usable(asset) && selectedAssetIds.has(asset.asset_id) ? 'checked' : ''
        const tags = (asset.tags || []).map(tag => `<span class="tag">${esc(tag)}</span>`).join('')
        return `<tr>
          <td><label class="check-hit"><input type="checkbox" data-asset-use="${esc(asset.asset_id)}" aria-label="把 ${esc(asset.title)} 挂到分镜" ${checked} ${usable(asset) ? '' : 'disabled'}></label></td>
          <td><strong>${esc(asset.title)}</strong><small>${esc(ASSET_SOURCE_LABEL[asset.source] || asset.source)}</small>${tags ? `<div class="tags">${tags}</div>` : ''}</td>
          <td><span class="badge ${authTone}">${esc(authLabel)}</span><select data-asset-project="${esc(asset.asset_id)}" aria-label="关联 ${esc(asset.title)} 的医美项目">${projectOptions(asset, asset.soyoung_slug || '')}</select></td>
          <td><small class="mono">${esc(asset.file_name || asset.file_path || '未填写路径')}</small></td>
          <td><div class="cell-actions">${asset.authorization_status === 'authorized' ? `<button type="button" data-asset-auth="revoked" data-asset-id="${esc(asset.asset_id)}">撤回授权</button>` : `<button type="button" data-asset-auth="authorized" data-asset-id="${esc(asset.asset_id)}">标记已授权</button>`}<button type="button" class="danger" data-del-asset="${esc(asset.asset_id)}">删除</button></div></td>
        </tr>`
      }).join('') : EmptyState('还没有本账号素材。请登记自己的成片或已获授权文件；不要把下载中心的他人作品收进来。', { columns: 5 }))
    } catch (error) {
      reportError(error)
    }
  }

  async function loadBlueprints(offset = historyOffset) {
    const ticket = ++historyRevision
    const res = await request(`/studio/blueprints?limit=${historyPerPage}&offset=${offset}`)
    if (ticket !== historyRevision) return
    historyTotal = res.total ?? (res.blueprints || []).length
    const lastOffset = Math.max(0, Math.ceil(historyTotal / historyPerPage) - 1) * historyPerPage
    if (offset > lastOffset && historyTotal > 0) {
      historyOffset = lastOffset
      return loadBlueprints(lastOffset)
    }
    historyOffset = offset
    blueprintsCache = res.blueprints || []
    if (viewedBlueprint && !blueprintsCache.some(bp => bp.blueprint_id === viewedBlueprint.blueprint_id)) {
      viewedBlueprint = null
      $('studio-history-preview').hidden = true
    }
    Table($('blueprint-rows'), blueprintsCache.length ? blueprintsCache.map(bp => `<tr>
      <td><strong>${esc(bp.title)}</strong><small class="mono">${esc(bp.blueprint_id)}</small></td>
      <td>${esc(BLUEPRINT_KIND_LABEL[bp.kind] || bp.kind)}<small>${bp.compliance_status === 'warning' ? '含合规改写提醒' : '自检未命中'}</small></td>
      <td>${formatTimestamp(bp.created_at)}</td>
      <td><div class="cell-actions"><button type="button" data-open-bp="${esc(bp.blueprint_id)}">查看</button><a class="button" href="/douyin-pipeline/api/studio/blueprints/${encodeURIComponent(bp.blueprint_id)}/export.html" download>导出</a><button type="button" class="danger" data-del-bp="${esc(bp.blueprint_id)}">删除</button></div></td>
    </tr>`).join('') : EmptyState('暂无历史方案。完成选题、对照、拆解或分镜后可在这里查看。', { columns: 4 }))
    const pager = $('studio-history-pager')
    if (pager) {
      pager.innerHTML = historyTotal > historyPerPage
        ? renderPager({ offset: historyOffset, total: historyTotal, pageSize: historyPerPage, scope: 'studio-history' })
        : ''
      bindPager(pager, {
        onPage: nextPage => {
          const pages = Math.max(1, Math.ceil(historyTotal / historyPerPage))
          const nextOffset = (Math.min(pages, Math.max(1, Math.trunc(nextPage))) - 1) * historyPerPage
          loadBlueprints(nextOffset).catch(reportError)
        },
      })
    }
  }

  function syncBenchmarkSummary() {
    const countNode = $('studio-benchmark-count')
    if (countNode) countNode.textContent = `已选 ${selectedBenchmarkIds.size} / 5 条标杆（最少 2 条）`
    const idsInput = $('studio-benchmark-form')?.elements?.workIds
    if (idsInput) idsInput.value = [...selectedBenchmarkIds].join(', ')
  }

  function renderBenchmarkCandidates() {
    const box = $('studio-benchmark-candidates')
    if (!box) return
    if (!candidateWorks.length) {
      box.innerHTML = '<p class="helper">本机尚未收录作品。请先到「作品搜索」或「作品导入」采集热门医美作品，或直接在下方输入作品 ID。</p>'
      return
    }
    box.innerHTML = candidateWorks.map(w => {
      const checked = selectedBenchmarkIds.has(w.aweme_id) ? 'checked' : ''
      const hasBd = breakdownWorkIds.has(w.aweme_id)
      return `<label class="bench-pick-item">
        <input type="checkbox" data-bench-pick="${esc(w.aweme_id)}" ${checked}>
        <div class="bench-pick-body">
          <strong>#${esc(w.aweme_id)} · ${esc(w.author_nickname || '未知作者')}</strong>
          <p class="clamp-2">${esc(w.caption || '无文案')}</p>
          <small>赞 ${num(w.digg_count)} · 藏 ${num(w.collect_count)} · 评 ${num(w.comment_count)}${hasBd ? ' · 已抽帧' : ''}</small>
        </div>
      </label>`
    }).join('')
  }

  async function loadBenchmarkCandidates(preselectIds = []) {
    for (const id of preselectIds) {
      if (selectedBenchmarkIds.size < 5 && /^\d{5,30}$/.test(String(id))) selectedBenchmarkIds.add(String(id))
    }
    try {
      const [worksRes, bdRes] = await Promise.all([
        request('/works?sort=engagement_desc&limit=18'),
        request('/breakdowns?limit=30'),
      ])
      candidateWorks = worksRes.works || []
      breakdownWorkIds = new Set((bdRes.items || []).filter(b => b.status === 'completed' && b.workId).map(b => String(b.workId)))
    } catch {
      candidateWorks = []
    }
    renderBenchmarkCandidates()
    syncBenchmarkSummary()
  }

  $('reload-blueprints')?.addEventListener('click', event => withBusy(event.currentTarget, loadBlueprints))

  const studio = $('view-studio')
  const topicForm = $('studio-topic-form')
  const benchmarkForm = $('studio-benchmark-form')
  const hookForm = $('studio-hook-form')
  const planForm = $('studio-plan-form')
  const checkForm = $('studio-compliance-form')
  let page = 'topic'
  let topicList = [], benchmarkBp = null, chosenTopic = null, hook = null, plan = null
  const revisions = { topic: 0, benchmark: 0, hook: 0, plan: 0, check: 0 }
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
    if (next === 'benchmark' && !candidateWorks.length) void loadBenchmarkCandidates()
    if (focus) {
      const title = visible?.querySelector(':scope > :not([hidden]) h2')
      title?.setAttribute('tabindex', '-1')
      title?.focus()
    }
  }

  function loadStudio() {
    void loadAssets()
    if (page === 'history') return loadBlueprints()
    if (page === 'benchmark') return loadBenchmarkCandidates()
  }

  function showStepLoading(step, title, detail) {
    const box = $(`studio-${step}-output`)
    if (!box) return
    box.hidden = false
    box.innerHTML = LoadingState(title, detail)
  }

  function renderResult(step, bp) {
    const box = $(`studio-${step}-output`)
    box.hidden = !bp
    box.innerHTML = bp ? renderBlueprintDetail(bp) + renderPublishFooter(bp) : ''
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

  function presentBenchmark(bp) {
    benchmarkBp = bp
    renderResult('benchmark', bp)
    displayPage(page, false)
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

  async function runBenchmarkCompare(rawIds) {
    const workIds = [...new Set(rawIds.map(s => String(s || '').trim()).filter(Boolean))]
    if (workIds.length < 2 || workIds.length > 5) throw new Error('请选择 2 至 5 条作品进行多标杆对照。')
    const ticket = ++revisions.benchmark
    const persona = benchmarkForm?.elements?.persona?.value || 'doctor_ip'
    showStepLoading('benchmark', '正在执行多标杆横向对照…', '正在汇总本地抽帧节奏、互动结构与评论痛点，并生成三大差异化医美克隆方向。')
    try {
      const { blueprint } = await request('/studio/benchmark-compare', { method: 'POST', body: { workIds, persona } })
      if (ticket !== revisions.benchmark) return
      presentBenchmark(blueprint)
      announce('多标杆横向对照已完成，已生成 3 条差异化医美克隆方向。')
    } catch (error) {
      if (ticket === revisions.benchmark) renderResult('benchmark', null)
      throw error
    }
  }

  async function generateHook() {
    const workId = hookForm.elements.workId.value.trim()
    const customCaption = hookForm.elements.customCaption.value.trim()
    if (!workId && !customCaption) throw new Error('请填写对标作品 ID 或开场文案。')
    const ticket = ++revisions.hook
    showStepLoading('hook', '正在执行 Hook 拆解…', '正在逆向黄金 3 秒开场心理学机制、四段式叙事结构与 5 条改写钩子。')
    const body = { ...(workId && { workId }), ...(customCaption && { customCaption }), ...(chosenTopic?.soyoungSlug && { soyoungSlug: chosenTopic.soyoungSlug }) }
    try {
      const { blueprint } = await request('/studio/hook-lab', { method: 'POST', body })
      if (ticket !== revisions.hook) return
      presentHook(blueprint)
      announce('Hook 拆解已保存，可继续创作分镜。')
    } catch (error) {
      if (ticket === revisions.hook) renderResult('hook', null)
      throw error
    }
  }

  async function openHookForWork(workId) {
    showView('studio', { load: false })
    selectSource(null, workId)
    displayPage('hook')
    await generateHook()
  }

  function openPlanFromHook(bp, openingIndex = 0) {
    if (!bp) return
    showView('studio', { load: false })
    const source = bp.soyoung_slug ? { soyoungSlug: bp.soyoung_slug, title: bp.payload?.matchedSoyoung?.name || bp.title } : null
    selectSource(source, bp.work_id || '')
    hookForm.elements.customCaption.value = bp.payload?.workSummary?.caption || ''
    presentHook(bp)
    const opening = bp.payload?.rewriteHooks?.[Number(openingIndex)]
    if (opening) planForm.elements.opening.value = opening.slice(0, 500)
    displayPage('plan')
  }

  async function openBenchmarkCompare(workIds = []) {
    showView('studio', { load: false })
    displayPage('benchmark')
    await loadBenchmarkCandidates(workIds)
    if (selectedBenchmarkIds.size >= 2) {
      await runBenchmarkCompare([...selectedBenchmarkIds])
    } else {
      announce('已加入对照池，请再勾选至少 1 条作品后点击“生成对照与克隆方向”。')
    }
  }

  function onSubmit(form, run) {
    form?.addEventListener('submit', event => {
      event.preventDefault()
      withBusy(event.submitter || form.querySelector('button[type="submit"]'), run)
    })
  }

  onSubmit(topicForm, async () => {
    const ticket = ++revisions.topic
    showStepLoading('topic', '正在生成备选选题…', '结合医美百科词库痛点与本机已采热门互动表现筛选高潜选题。')
    const body = { category: topicForm.elements.category.value, keyword: topicForm.elements.keyword.value.trim() }
    try {
      const { blueprint } = await request('/studio/topic-radar', { method: 'POST', body })
      if (ticket === revisions.topic) presentTopic(blueprint)
    } catch (error) {
      if (ticket === revisions.topic) renderResult('topic', null)
      throw error
    }
  })
  onSubmit(benchmarkForm, async () => {
    const inputIds = String(benchmarkForm.elements.workIds.value || '').split(/[\s,，]+/).filter(Boolean)
    const ids = inputIds.length ? inputIds : [...selectedBenchmarkIds]
    await runBenchmarkCompare(ids)
  })
  onSubmit(hookForm, generateHook)
  onSubmit(planForm, async () => {
    if (!hook) throw new Error('请先生成开场拆解。')
    const ticket = ++revisions.plan
    showStepLoading('plan', '正在生成合规克隆分镜…', '正在按人设与 48 秒五段节拍生成双栏对照分镜并执行医疗广告词自检。')
    const body = { sourceHookId: hook.blueprint_id, openingText: planForm.elements.opening.value.trim(), persona: planForm.elements.persona.value, assetIds: [...selectedAssetIds] }
    try {
      const { blueprint } = await request('/studio/clone-plan', { method: 'POST', body })
      if (ticket === revisions.plan) {
        presentPlan(blueprint)
        announce('分镜脚本已保存，可继续检查口播与屏幕文字。')
      }
    } catch (error) {
      if (ticket === revisions.plan) renderResult('plan', null)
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
    const box = $('studio-compliance-result')
    box.className = 'compliance-box'
    box.innerHTML = LoadingState('正在执行医疗广告合规自检…')
    box.hidden = false
    let result
    try {
      result = await request('/studio/compliance-check', { method: 'POST', body: { text } })
    } catch (error) {
      if (ticket === revisions.check) box.hidden = true
      throw error
    }
    if (ticket !== revisions.check) return
    const warning = result.status === 'warning'
    box.className = `compliance-box ${warning ? 'warn' : ''}`
    box.innerHTML = `<strong>${warning ? `检出 ${result.hits.length} 处风险表达` : '未发现常见医疗广告违禁词'}</strong>
      ${warning ? `<ul>${result.hits.map(hit => `<li><code>${esc(hit.term)}</code> · ${esc(hit.category)}，建议「${esc(hit.replacement)}」</li>`).join('')}</ul><p>建议改写稿</p><pre>${esc(result.rewrittenText)}</pre>` : ''}
      <small>${esc(result.disclaimer)}</small>`
    box.hidden = false
  })

  benchmarkForm?.addEventListener('change', event => {
    const check = event.target.closest('input[data-bench-pick]')
    if (!check) return
    const id = check.dataset.benchPick
    if (check.checked) {
      if (selectedBenchmarkIds.size >= 5) {
        check.checked = false
        announce('单次多标杆对照最多勾选 5 条作品。')
        return
      }
      selectedBenchmarkIds.add(id)
    } else {
      selectedBenchmarkIds.delete(id)
    }
    syncBenchmarkSummary()
  })

  document.addEventListener('change', event => {
    const use = event.target.closest('input[data-asset-use]')
    if (use) {
      if (use.checked) selectedAssetIds.add(use.dataset.assetUse)
      else selectedAssetIds.delete(use.dataset.assetUse)
      return
    }
    const project = event.target.closest('select[data-asset-project]')
    if (!project) return
    withBusy(project, async () => {
      try {
        await request(`/assets/${encodeURIComponent(project.dataset.assetProject)}`, {
          method: 'PATCH',
          body: { soyoungSlug: project.value || null },
        })
        announce('已更新素材关联的医美项目。')
      } finally {
        await loadAssets()
      }
    })
  })

  $('asset-form')?.addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    withBusy(event.submitter, async () => {
      const title = form.elements.title.value.trim()
      const source = form.elements.source.value
      const authorizationStatus = form.elements.authorizationStatus.value
      const soyoungSlug = form.elements.soyoungSlug.value.trim()
      const filePath = form.elements.filePath.value.trim()
      const tags = form.elements.tags.value.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean)
      await request('/assets', {
        method: 'POST',
        body: {
          title,
          source,
          authorizationStatus,
          ...(soyoungSlug ? { soyoungSlug } : {}),
          ...(filePath ? { filePath } : {}),
          ...(tags.length ? { tags } : {}),
        },
      })
      form.reset()
      announce('已收入本账号素材库。下载中心的他人作品不会从这里进入克隆分镜。')
      await loadAssets()
    })
  })

  $('reload-assets')?.addEventListener('click', event => withBusy(event.currentTarget, loadAssets))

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
    } else if (bp.kind === 'benchmark_compare') {
      selectedBenchmarkIds.clear()
      for (const item of bp.payload?.items || []) selectedBenchmarkIds.add(item.aweme_id)
      syncBenchmarkSummary()
      presentBenchmark(bp)
      displayPage('benchmark')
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
    if (button.id === 'studio-benchmark-auto') {
      selectedBenchmarkIds.clear()
      for (const w of candidateWorks.slice(0, 3)) selectedBenchmarkIds.add(w.aweme_id)
      renderBenchmarkCandidates()
      syncBenchmarkSummary()
      if (selectedBenchmarkIds.size >= 2) {
        withBusy(button, () => runBenchmarkCompare([...selectedBenchmarkIds]))
      } else {
        announce('当前本机作品不足 2 条，请先到作品搜索采集热门作品。')
      }
      return
    }
    if (button.dataset.studioPage) {
      displayPage(button.dataset.studioPage)
      if (page === 'history' || page === 'benchmark') withBusy(button, loadStudio)
    } else if (button.hasAttribute('data-use-topic')) {
      const topic = topicList[Number(button.dataset.useTopic)]
      if (topic) {
        selectSource(topic)
        displayPage('hook')
      }
    } else if (button.hasAttribute('data-use-direction')) {
      const idx = Number(button.dataset.useDirection)
      if (!benchmarkBp || Number.isNaN(idx)) return
      withBusy(button, async () => {
        const ticket = ++revisions.plan
        showStepLoading('plan', '正在按选定方向生成双栏分镜…', '正在生成 48 秒五段节拍脚本、原片参考对照及合规检查。')
        displayPage('plan')
        try {
          const { blueprint } = await request('/studio/clone-plan', {
            method: 'POST',
            body: { sourceBenchmarkId: benchmarkBp.blueprint_id, directionIndex: idx, assetIds: [...selectedAssetIds] },
          })
          if (ticket !== revisions.plan) return
          planForm.hidden = false
          planForm.elements.persona.value = blueprint.payload?.persona?.id || 'doctor_ip'
          planForm.elements.opening.value = (blueprint.payload?.shots?.[0]?.voiceover || '').slice(0, 500)
          presentPlan(blueprint)
          displayPage('plan')
          announce('已按选定克隆方向生成双栏可视化分镜，可继续精修或导出离线 SOP。')
        } catch (error) {
          if (ticket === revisions.plan) renderResult('plan', null)
          throw error
        }
      })
    } else if (button.hasAttribute('data-use-opening')) {
      const opening = hook?.payload.rewriteHooks?.[Number(button.dataset.useOpening)]
      if (opening) {
        clearPlan()
        planForm.elements.opening.value = opening.slice(0, 500)
        displayPage('plan')
      }
    } else if (button.dataset.exportBp) {
      withBusy(button, async () => {
        const panel = button.closest('article, .studio-result, [data-studio-panel]') || studio
        try {
          const res = await request(`/studio/blueprints/${encodeURIComponent(button.dataset.exportBp)}/export`, { method: 'POST', body: {} })
          const copy = panel?.querySelector('[data-export-copy]')
          if (copy) {
            copy.hidden = false
            copy.textContent = res.copy?.text || ''
          }
          const badge = panel?.querySelector('[data-publication]')
          if (badge && res.blueprint) {
            const ready = res.blueprint.publication_status === 'publish_ready'
            badge.className = `badge ${ready ? 'ok' : 'neutral'}`
            badge.textContent = ready ? '可发布文案' : '草稿'
          }
          announce('可发布文案已导出到下方文本框，可整段复制。')
          await loadBlueprints()
        } catch (error) {
          throw error
        }
      })
    } else if (button.dataset.assetAuth && button.dataset.assetId) {
      withBusy(button, async () => {
        await request(`/assets/${encodeURIComponent(button.dataset.assetId)}`, {
          method: 'PATCH',
          body: { authorizationStatus: button.dataset.assetAuth },
        })
        announce(button.dataset.assetAuth === 'authorized' ? '已标记为已授权，可挂到克隆分镜镜号。' : '已撤回授权，该素材不再进入新分镜。')
        await loadAssets()
      })
    } else if (button.dataset.delAsset) {
      withBusy(button, async () => {
        await request(`/assets/${encodeURIComponent(button.dataset.delAsset)}`, { method: 'DELETE' })
        selectedAssetIds.delete(button.dataset.delAsset)
        announce('已从本账号素材库删除。')
        await loadAssets()
      })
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
        if (benchmarkBp?.blueprint_id === id) {
          benchmarkBp = null
          renderResult('benchmark', null)
        }
        if (hook?.blueprint_id === id) clearHook()
        if (plan?.blueprint_id === id) { clearPlan(); displayPage(page, false) }
        await loadBlueprints()
      })
    }
  })

  return { loadStudio, openHookForWork, openBenchmarkCompare, openPlanFromHook }
}
