// 作品分析面板：爆款率仪表 + 本条/爆款基线两侧对照图 + 大模型可比较差异。
// 指标口径来自 autoclip 研究（2026-10「什么在驱动播放」），包装类只作底线不计入爆款率。
import { escapeHtml as esc } from './report-view.js'
import { LoadingState, Modal } from './components.js'

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null)

export function createWorkAnalysis({ request, withBusy, announce, reportError, api }) {
  const dialog = document.getElementById('work-analysis-dialog')
  const modal = dialog ? Modal(dialog) : null
  const body = document.getElementById('work-analysis-body')
  const heading = document.getElementById('work-analysis-title')
  let target = null
  let payload = null

  function gauge(score, grade) {
    const pct = Math.max(0, Math.min(100, Number.isFinite(score) ? score : 0))
    const r = 54
    const cx = 78
    const cy = 66
    const angle = Math.PI * (1 - pct / 100)
    const x = cx + r * Math.cos(angle)
    const y = cy - r * Math.sin(angle)
    const tone = !Number.isFinite(score) ? 'unknown' : score >= 75 ? 'good' : score >= 55 ? 'mid' : score >= 35 ? 'weak' : 'bad'
    return `<div class="analysis-gauge tone-${tone}">
      <svg viewBox="0 0 156 82" role="img" aria-label="爆款率 ${Number.isFinite(score) ? score : 0} 分，评级 ${esc(grade || '数据不足')}">
        <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}" class="gauge-track" />
        <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${round(x, 2)} ${round(y, 2)}" class="gauge-value" />
        <text x="${cx}" y="${cy - 10}" class="gauge-number">${Number.isFinite(score) ? score : '—'}</text>
        <text x="${cx}" y="${cy + 6}" class="gauge-unit">爆款率</text>
      </svg>
      <p class="analysis-grade">${esc(grade || '数据不足')}</p>
    </div>`
  }

  function barRow(metric) {
    const current = Number.isFinite(metric.value) ? metric.value : null
    const baseline = Number.isFinite(metric.baselineValue) ? metric.baselineValue : null
    const scale = Math.max(current ?? 0, baseline ?? 0, 1e-6)
    const currentWidth = current === null ? 0 : Math.max(0, Math.min(100, (current / scale) * 100))
    const baselineWidth = baseline === null ? 0 : Math.max(0, Math.min(100, (baseline / scale) * 100))
    const unavailable = !metric.available
    const left = unavailable
      ? '<span class="analysis-value muted">不可得</span>'
      : `<span class="analysis-value">${esc(metric.display)}</span><progress class="analysis-bar" max="100" value="${currentWidth.toFixed(1)}"></progress>`
    const right = baseline === null
      ? `<span class="analysis-value muted">${esc(metric.baselineDisplay || '无基线')}</span>`
      : `<progress class="analysis-bar" max="100" value="${baselineWidth.toFixed(1)}"></progress><span class="analysis-value">${esc(metric.baselineDisplay || '')}</span>`
    const scoreCell = Number.isFinite(metric.score)
      ? `<span class="analysis-score">${metric.score}</span>`
      : '<span class="analysis-score muted">—</span>'
    return `<div class="analysis-row ${unavailable ? 'is-unavailable' : ''}">
      <div class="analysis-side left">${left}</div>
      <div class="analysis-label"><strong>${esc(metric.label)}</strong>${scoreCell}</div>
      <div class="analysis-side right">${right}</div>
    </div>`
  }

  function chart(metrics) {
    const rows = metrics.map(barRow).join('')
    return `<div class="analysis-chart">
      <div class="analysis-row head"><div class="analysis-side left">本条作品</div><div class="analysis-label">指标 / 得分</div><div class="analysis-side right">爆款基线</div></div>
      ${rows}
    </div>`
  }

  function floorList(checks) {
    if (!checks?.length) return '<p class="helper">没有可检查的底线项（需要本地素材文件与拆解报告）。</p>'
    const items = checks.map(check => {
      const tone = check.status === 'ok' ? 'ok' : check.status === 'warn' ? 'warn' : check.status === 'bad' ? 'bad' : 'info'
      return `<li class="analysis-floor ${tone}"><div><strong>${esc(check.label)}</strong><small>${esc(check.value)} · 目标 ${esc(check.target)}</small></div><p>${esc(check.note || '')}</p></li>`
    }).join('')
    return `<ul class="analysis-floor-list">${items}</ul>`
  }

  function render(data) {
    payload = data
    const viral = data.viralRate || {}
    const baseline = data.baseline || {}
    const content = (data.metrics || []).filter(item => item.group === 'content')
    const diagnostic = (data.metrics || []).filter(item => item.group === 'diagnostic')
    const notes = [...(data.notes || []), ...(data.warnings || [])]
    const deep = data.deep || {}
    const deepNote = deep.available
      ? `深度指标（${esc(deep.file || '本地素材')}）：响度 ${deep.loudness?.integrated ?? '—'} LUFS、真峰 ${deep.loudness?.truePeakDb ?? '—'} dBTP、黑位 p1 ${deep.black?.p1 ?? '—'}/255、切点 ${deep.cuts?.count ?? '—'} 个（${deep.cuts?.perMinute ?? '—'} 切/分）。黑位与切点是近似测量。`
      : `深度指标不可得：${esc(deep.reason || '本机没有对应视频文件')}。`
    body.innerHTML = `
      <header class="analysis-head">
        <div>
          <p class="analysis-source">口径来源：autoclip 研究《158 条短视频告诉我们什么在驱动播放》</p>
          <h3>${esc(data.subject?.title || '作品分析')}</h3>
          <p class="helper">基线：${esc(baseline.scopeLabel || '—')} · ${baseline.sampleSize ?? 0} 条可比作品 · 表现口径：${esc(baseline.performanceLabel || '—')}</p>
        </div>
        ${gauge(viral.score, viral.grade)}
      </header>
      <div class="analysis-summary">
        <div><small>表现分位</small><strong>${viral.percentile === null || viral.percentile === undefined ? '样本不足' : viral.percentile + '%'}</strong></div>
        <div><small>爆款线</small><strong>${viral.hit === null ? '不可判定' : viral.hit ? '已达到' : '未达到'}</strong></div>
        <div><small>评分覆盖度</small><strong>${Math.round((viral.coverage ?? 0) * 100)}%</strong></div>
        <div><small>基线表现中位</small><strong>${baseline.performanceMedian ?? '—'}</strong></div>
      </div>
      ${viral.gaps?.length ? `<p class="analysis-gaps"><strong>主要短板：</strong>${viral.gaps.map(item => esc(item.label) + '（丢分 ' + item.loss + '）').join('、')}</p>` : ''}
      <section class="analysis-section">
        <h4>两侧对照：本条 vs 爆款基线</h4>
        <p class="helper">内容侧指标按文章证据加权计入爆款率；包装与互动结构只作诊断，不参与打分。</p>
        ${chart(content)}
      </section>
      <section class="analysis-section">
        <h4>诊断信号（不计入爆款率）</h4>
        ${chart(diagnostic)}
      </section>
      <section class="analysis-section">
        <h4>技术底线</h4>
        ${floorList(data.floor)}
        <p class="helper">${esc(deepNote)}</p>
      </section>
      <section class="analysis-section">
        <h4>大模型可比较差异</h4>
        <div class="card-actions"><button type="button" id="analysis-compare">让模型对比差异</button></div>
        <div id="analysis-comparison" class="analysis-comparison" aria-live="polite"></div>
      </section>
      ${notes.length ? `<ul class="analysis-notes">${notes.map(note => '<li>' + esc(note) + '</li>').join('')}</ul>` : ''}
      <p class="helper">基线口径来自文章「证据卫生」：只在同一账号内比较，跨账号对比包装没有意义；爆款率是内容侧加权估算，不是平台播放预测。</p>`
  }

  function renderComparison(comparison) {
    const box = document.getElementById('analysis-comparison')
    if (!box) return
    const gaps = (comparison.gaps || []).filter(item => item.label)
    const wins = (comparison.wins || []).filter(item => item.label)
    const actions = comparison.actions || []
    box.innerHTML = `
      <p class="analysis-verdict">${esc(comparison.verdict || '')}</p>
      ${gaps.length ? `<h5>落后于基线</h5><ul class="analysis-gap-list">${gaps.map(item => `<li><strong>${esc(item.label)}</strong>（本条 ${esc(item.current || '—')} / 基线 ${esc(item.baseline || '—')}）<p>${esc(item.why || '')}${item.advice ? '<br>建议：' + esc(item.advice) : ''}</p></li>`).join('')}</ul>` : ''}
      ${wins.length ? `<h5>领先于基线</h5><ul class="analysis-win-list">${wins.map(item => `<li><strong>${esc(item.label)}</strong>（本条 ${esc(item.current || '—')} / 基线 ${esc(item.baseline || '—')}）<p>${esc(item.why || '')}</p></li>`).join('')}</ul>` : ''}
      ${actions.length ? `<h5>下一步</h5><ol class="analysis-action-list">${actions.map(action => '<li>' + esc(action) + '</li>').join('')}</ol>` : ''}
      <p class="helper">结论来自外层 DSH 全局模型（${esc(comparison.model || '')}），只作参考。</p>`
  }

  async function open(workId, breakdownId) {
    if (!dialog || !body) return
    target = { workId: workId || '', breakdownId: breakdownId || '' }
    heading.textContent = '作品分析'
    body.innerHTML = LoadingState('正在读取指标与基线…', '正在核算内容侧爆款率、同账号/关键词对照基线与本地技术底线。')
    if (!dialog.open) modal.show()
    try {
      const query = new URLSearchParams()
      if (target.workId) query.set('workId', target.workId)
      if (target.breakdownId) query.set('breakdownId', target.breakdownId)
      const { analysis } = await request(`/analysis?${query.toString()}`)
      if (!target) return
      render(analysis)
    } catch (error) {
      if (!target) return
      body.innerHTML = `<p class="analysis-error">${esc(error.message || '作品分析读取失败，请关闭后重试。')}</p>`
      reportError?.(error)
    }
  }

  body?.addEventListener?.('click', event => {
    const button = event.target.closest('#analysis-compare')
    if (!button || !target) return
    event.preventDefault()
    withBusy(button, async () => {
      const box = document.getElementById('analysis-comparison')
      if (box) box.innerHTML = LoadingState('正在调用大模型对比差异…', '正在分析本条作品与爆款基线之间的关键差距与可落地改写动作。')
      try {
        const { comparison } = await request('/analysis/compare', { method: 'POST', body: target })
        renderComparison(comparison)
        announce?.('模型已给出与爆款基线的差异结论。')
      } catch (error) {
        if (box) box.innerHTML = `<p class="analysis-error">${esc(error.message || '模型对比失败，请检查 DSH 全局模型设置。')}</p>`
        reportError?.(error)
      }
    })
  })

  document.getElementById('work-analysis-close')?.addEventListener('click', () => dialog?.close())
  dialog?.addEventListener?.('close', () => { target = null; payload = null; body?.replaceChildren() })

  return {
    openForWork: workId => open(workId, ''),
    openForBreakdown: (workId, breakdownId) => open(workId, breakdownId),
    dispose() { modal?.dispose() },
  }
}
