// 作品分析：把 autoclip 研究（2026-10「什么在驱动播放」）的可量化口径落到本机数据上。
// 设计取舍全部来自文章证据：
//   · 发现 1/2/3/4/5 → 内容侧指标（入点、标题具体性、钩子密度、时长）权重高；
//   · 发现 6 → 包装（花字/贴纸/推近/音效/响度）只做**底线**，不作为增长杠杆，不计入爆款率；
//   · 2.2 证据卫生 → 只在同一账号内比较，基线优先同账号，不足再回退同关键词、全库；
//   · 文章「低播条赞率往往更高」→ 赞率只做诊断信号，不进入爆款率打分。
// 表现口径：作品有播放量就用播放量；抖音采集常拿不到播放量时，退回本项目既有的互动权重分
// （点赞 + 评论×2 + 收藏×2 + 分享×3，与 works 表 engagement 排序同口径），并在结果里标明用的是哪一种。
export const MIN_BASELINE_SAMPLES = 3
export const PERCENTILE_MIN_SAMPLES = 5
export const ENGAGEMENT_WEIGHTS = { digg: 1, comment: 2, collect: 2, share: 3 }

export const FACE_PATTERN = /人脸|脸|表情|眼睛|嘴|微笑|大笑|笑|惊讶|出镜|口播|人像|嘉宾|主播|面孔|看向镜头/
export const EVENT_PATTERN = /演示|操作|产品|特写|举起|拿起|动作|手势|反应|展示|拆开|摔|按|递|试|上手/
export const PLAIN_PATTERN = /档案|黑屏|空镜|风景|字幕卡|文字卡|片头|片尾|标题卡|静态图|屏幕录制/
export const NUMBER_PATTERN = /\d/
export const QUOTE_PATTERN = /[""「」『』"']/
export const ASSERT_PATTERN = /其实|真相|居然|没想到|根本|从来|永远|反而|才是|说白了|第一次|最|别再|千万别|凭什么/
export const ACTION_PATTERN = /实测|亲测|教你|换成|改成|把|用|别|如何|怎么|为什么|这样做|方法|教程/
export const STORY_PATTERN = /结果|后来|因为|所以|但是|然而|对比|第一次|于是/
export const NAME_PATTERN = /@|老师|医生|专家|博主|主播|明星|教授|院长|总监|作者|[\u4e00-\u9fa5]{2,4}(说|表示|回应|解释|透露|坦言|直言|称|喊|怼|吐槽)/

export function engagementScore(work) {
  if (!work) return 0
  const total = Object.entries(ENGAGEMENT_WEIGHTS).reduce((sum, [field, weight]) => sum + (Number(work[field + '_count']) || 0) * weight, 0)
  return total
}

export function performanceOf(work) {
  const play = Number(work?.play_count)
  if (Number.isFinite(play) && play > 0) return { value: play, kind: 'play', label: '播放量' }
  const engagement = engagementScore(work)
  if (engagement > 0) return { value: engagement, kind: 'engagement', label: '互动权重分（无播放量）' }
  return { value: null, kind: 'none', label: '无可用表现数据' }
}

export function ratioScore(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0
  const clamped = Math.max(ratio, 1e-3)
  const score = 50 + 50 * (Math.log2(clamped) / Math.log2(20))
  return Math.max(0, Math.min(100, Math.round(score)))
}

export function scoreDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  if (seconds <= 90) return seconds <= 60 ? 95 : 100
  if (seconds <= 135) return 70
  if (seconds <= 180) return 45
  return 30
}

export function classifyOpening(visualText) {
  if (typeof visualText !== 'string' || !visualText.trim()) return 'unknown'
  const text = visualText.trim()
  if (FACE_PATTERN.test(text)) return 'face'
  if (EVENT_PATTERN.test(text)) return 'event'
  if (PLAIN_PATTERN.test(text)) return 'plain'
  return 'unknown'
}

export const OPENING_SCORE = { face: 100, event: 70, plain: 20, unknown: null }
export const OPENING_LABEL = { face: '首镜有人脸', event: '首镜有可见事件', plain: '首镜平淡', unknown: '无首镜证据' }

export function scoreTitle(caption) {
  if (typeof caption !== 'string' || !caption.trim()) return null
  const text = caption.trim()
  let score = 0
  if (NUMBER_PATTERN.test(text)) score += 25
  if (NAME_PATTERN.test(text)) score += 25
  if (QUOTE_PATTERN.test(text)) score += 15
  if (ASSERT_PATTERN.test(text)) score += 20
  if (ACTION_PATTERN.test(text)) score += 15
  return Math.min(100, score)
}

export function hookDensity(caption) {
  if (typeof caption !== 'string' || !caption.trim()) return null
  const text = caption.trim()
  const words = Math.max(1, text.length)
  let hits = 0
  if (NUMBER_PATTERN.test(text)) hits += 1
  for (const pattern of [ASSERT_PATTERN, STORY_PATTERN]) {
    const found = text.match(new RegExp(pattern.source, 'g'))
    if (found) hits += found.length
  }
  return Number(((hits / words) * 1000).toFixed(2))
}

export function median(values) {
  const list = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b)
  if (!list.length) return null
  const middle = Math.floor(list.length / 2)
  return list.length % 2 ? list[middle] : Number(((list[middle - 1] + list[middle]) / 2).toFixed(2))
}

export function percentileOf(value, list) {
  if (!Number.isFinite(value) || !list.length) return null
  const sorted = [...list].sort((a, b) => a - b)
  const below = sorted.filter(item => item < value).length
  const equal = sorted.filter(item => item === value).length
  return Math.round(((below + equal / 2) / sorted.length) * 100)
}

export function pickBaseline(subject, pools, { minSamples = MIN_BASELINE_SAMPLES } = {}) {
  const scopeOrder = [
    { scope: 'author', label: '同账号作品', rows: pools.author || [] },
    { scope: 'keyword', label: '同关键词作品', rows: pools.keyword || [] },
    { scope: 'global', label: '全库作品', rows: pools.global || [] },
  ]
  for (const candidate of scopeOrder) {
    const rows = candidate.rows.filter(row => performanceOf(row).value !== null && row.aweme_id !== subject?.aweme_id)
    if (rows.length >= minSamples) return { scope: candidate.scope, scopeLabel: candidate.label, rows, sampleSize: rows.length, fallback: candidate.scope !== 'author', weak: false }
  }
  const fallback = scopeOrder[scopeOrder.length - 1]
  const rows = fallback.rows.filter(row => performanceOf(row).value !== null && row.aweme_id !== subject?.aweme_id)
  return { scope: fallback.scope, scopeLabel: fallback.label, rows, sampleSize: rows.length, fallback: true, weak: rows.length < minSamples }
}

export const CONTENT_WEIGHTS = {
  duration_fit: 0.15,
  hook_opening: 0.25,
  title_specificity: 0.2,
  hook_density: 0.15,
  breakout: 0.15,
  engage_depth: 0.1,
}

function metric({ key, label, group, weight = 0, value, display, unit = '', baselineValue = null, baselineDisplay = null, baselineNote = '', score = null, available = true, note = '', source = '', delta = null, ratio = null }) {
  return { key, label, group, weight, value, display, unit, baselineValue, baselineDisplay, baselineNote, score, available, note, source, delta, ratio }
}

export function buildMetrics({ subject, baseline, report, deep, followerCount }) {
  const rows = baseline.rows
  const performance = performanceOf(subject)
  const baselinePerformance = rows.map(row => performanceOf(row).value).filter(Number.isFinite)
  const baselineDuration = median(rows.map(row => row.duration_seconds).filter(Number.isFinite))
  const baselineTitle = median(rows.map(row => scoreTitle(row.caption)).filter(Number.isFinite))
  const baselineDensity = median(rows.map(row => hookDensity(row.caption)).filter(Number.isFinite))
  const baselineHookPass = baseline.hookPassRate ?? null
  const duration = deep?.durationSeconds ?? subject.duration_seconds ?? report?.duration ?? null
  const metrics = []

  metrics.push(metric({
    key: 'duration_fit', label: '时长适配', group: 'content', weight: CONTENT_WEIGHTS.duration_fit,
    value: duration, display: duration ? `${duration.toFixed(1)} 秒` : '不可得', unit: '秒',
    baselineValue: baselineDuration, baselineDisplay: baselineDuration ? `${baselineDuration} 秒（中位）` : '无基线',
    score: scoreDuration(duration), available: Number.isFinite(duration),
    note: '文章默认 ≤90 秒最好，90–135 秒可接受，超过 135 秒除非素材是连续争论或大笑。',
  }))

  const opening = classifyOpening(report?.shots?.[0]?.visual)
  metrics.push(metric({
    key: 'hook_opening', label: '入点质量', group: 'content', weight: CONTENT_WEIGHTS.hook_opening,
    value: opening, display: OPENING_LABEL[opening], unit: '',
    baselineValue: baselineHookPass, baselineDisplay: baselineHookPass === null ? '基线无拆解证据' : `${baselineHookPass}% 有脸或事件`,
    score: OPENING_SCORE[opening], available: opening !== 'unknown',
    note: '文章发现 2：前约 1.5 秒要有人脸或看得见的事件，剪辑里加不出来，只能靠选入点。',
  }))

  const titleScore = scoreTitle(subject.caption)
  metrics.push(metric({
    key: 'title_specificity', label: '标题具体性', group: 'content', weight: CONTENT_WEIGHTS.title_specificity,
    value: titleScore, display: titleScore === null ? '不可得' : `${titleScore} / 100`, unit: '分',
    baselineValue: baselineTitle, baselineDisplay: baselineTitle === null ? '无基线' : `${baselineTitle} 分（中位）`,
    score: titleScore, available: titleScore !== null,
    note: '文章发现 3：具体标题写「人名 + 具体行为 / 数字」，抽象口号出不了粉丝圈。',
  }))

  const density = hookDensity(subject.caption)
  const densityRatio = density !== null && baselineDensity ? density / baselineDensity : null
  metrics.push(metric({
    key: 'hook_density', label: '钩子密度', group: 'content', weight: CONTENT_WEIGHTS.hook_density,
    value: density, display: density === null ? '不可得' : `${density} / 千字`, unit: '/千字',
    baselineValue: baselineDensity, baselineDisplay: baselineDensity === null ? '无基线' : `${baselineDensity} / 千字（中位）`,
    ratio: densityRatio, score: densityRatio === null ? null : ratioScore(densityRatio),
    available: density !== null && baselineDensity !== null,
    note: '文章用「每千词的数字 / 断言 / 故事信号」做钩子密度，这里同口径换算。',
  }))

  const follower = Number.isFinite(followerCount) && followerCount > 0 ? followerCount : null
  const breakout = performance.value !== null && follower ? performance.value / follower : null
  const baselineBreakout = median(rows.map(row => {
    const accountFollower = row.follower_count
    const value = performanceOf(row).value
    return Number.isFinite(accountFollower) && accountFollower > 0 && value !== null ? value / accountFollower : null
  }).filter(Number.isFinite))
  const breakoutRatio = breakout !== null && baselineBreakout ? breakout / baselineBreakout : null
  metrics.push(metric({
    key: 'breakout', label: '破圈指数', group: 'content', weight: CONTENT_WEIGHTS.breakout,
    value: breakout, display: breakout === null ? '不可得' : `${breakout.toFixed(2)} 倍`, unit: '倍',
    baselineValue: baselineBreakout, baselineDisplay: baselineBreakout === null ? '无基线' : `${Number(baselineBreakout.toFixed(2))} 倍（中位）`,
    ratio: breakoutRatio, score: breakoutRatio === null ? null : ratioScore(breakoutRatio),
    available: breakoutRatio !== null,
    note: `${performance.label} ÷ 粉丝：破圈指数高说明触达了粉丝以外的人（文章发现 1 的核心解释）。`,
  }))

  const totalEngagement = engagementScore(subject)
  const engage = totalEngagement > 0 ? (Number(subject.comment_count) + Number(subject.share_count)) / totalEngagement : null
  const baselineEngage = median(rows.map(row => {
    const total = engagementScore(row)
    return total > 0 ? (Number(row.comment_count) + Number(row.share_count)) / total : null
  }).filter(Number.isFinite))
  const engageRatio = engage !== null && baselineEngage ? engage / baselineEngage : null
  metrics.push(metric({
    key: 'engage_depth', label: '互动深度', group: 'content', weight: CONTENT_WEIGHTS.engage_depth,
    value: engage, display: engage === null ? '不可得' : `${(engage * 100).toFixed(2)}%`, unit: '%',
    baselineValue: baselineEngage, baselineDisplay: baselineEngage === null ? '无基线' : `${(baselineEngage * 100).toFixed(2)}%（中位）`,
    ratio: engageRatio, score: engageRatio === null ? null : ratioScore(engageRatio),
    available: engageRatio !== null,
    note: '（评论 + 分享）÷ 互动总量：讨论与转发是破圈的直接信号。',
  }))

  const likeBase = performance.kind === 'play' ? performance.value : totalEngagement
  const likeRate = likeBase > 0 ? Number(subject.digg_count) / likeBase : null
  const baselineLikeRate = median(rows.map(row => {
    const base = performanceOf(row).kind === 'play' ? performanceOf(row).value : engagementScore(row)
    return base > 0 ? Number(row.digg_count) / base : null
  }).filter(Number.isFinite))
  metrics.push(metric({
    key: 'like_rate', label: '赞率', group: 'diagnostic', weight: 0,
    value: likeRate, display: likeRate === null ? '不可得' : `${(likeRate * 100).toFixed(2)}%`, unit: '%',
    baselineValue: baselineLikeRate, baselineDisplay: baselineLikeRate === null ? '无基线' : `${(baselineLikeRate * 100).toFixed(2)}%（中位）`,
    score: null, available: likeRate !== null,
    note: '文章发现：低播条赞率往往更高（只触达粉丝）；赞率低于 0.05% 疑似投放异常，不作结论。',
  }))

  const collectRate = totalEngagement > 0 ? Number(subject.collect_count) / totalEngagement : null
  const baselineCollectRate = median(rows.map(row => {
    const total = engagementScore(row)
    return total > 0 ? Number(row.collect_count) / total : null
  }).filter(Number.isFinite))
  metrics.push(metric({
    key: 'collect_rate', label: '收藏占比', group: 'diagnostic', weight: 0,
    value: collectRate, display: collectRate === null ? '不可得' : `${(collectRate * 100).toFixed(2)}%`, unit: '%',
    baselineValue: baselineCollectRate, baselineDisplay: baselineCollectRate === null ? '无基线' : `${(baselineCollectRate * 100).toFixed(2)}%（中位）`,
    score: null, available: collectRate !== null,
    note: '收藏占比更多反映账号品味与包装一致度，文章认为它不带来传播量。',
  }))

  const cutRate = deep?.cuts?.perMinute ?? null
  metrics.push(metric({
    key: 'cut_rate', label: '切镜率', group: 'diagnostic', weight: 0,
    value: cutRate, display: cutRate === null ? '不可得（需本地素材）' : `${cutRate} 切/分`, unit: '切/分',
    baselineValue: null, baselineDisplay: '基线无本地素材',
    score: null, available: cutRate !== null,
    note: '文章发现 6：切镜率与播放没有一致关系，高播低播都在用，不作为杠杆。',
  }))

  return { metrics, baselinePerformance, baselineDuration, baselineTitle, baselineDensity, baselineBreakout, baselineEngage, performance }
}

export function buildViralRate(metrics, { performance, baselinePerformance, sampleSize }) {
  const content = metrics.filter(item => item.group === 'content')
  const available = content.filter(item => item.available && Number.isFinite(item.score))
  const totalWeight = available.reduce((sum, item) => sum + item.weight, 0)
  const coverage = content.reduce((sum, item) => sum + (item.available && Number.isFinite(item.score) ? item.weight : 0), 0)
  const score = totalWeight > 0 ? Math.round(available.reduce((sum, item) => sum + item.weight * item.score, 0) / totalWeight) : null
  // 可得指标不足一半时不给结论性评级：两条指标撑起来的 98 分不等于爆款候选。
  const grade = score === null ? '数据不足' : coverage < 0.5 ? '证据不足' : score >= 75 ? '爆款候选' : score >= 55 ? '有爆款相' : score >= 35 ? '待优化' : '偏弱'
  const percentile = sampleSize >= PERCENTILE_MIN_SAMPLES && performance?.value !== null ? percentileOf(performance.value, baselinePerformance) : null
  const sorted = [...baselinePerformance].sort((a, b) => a - b)
  const p75 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))] : null
  const hit = performance?.value !== null && performance?.value !== undefined && Number.isFinite(p75) ? performance.value >= p75 : null
  const drivers = available
    .map(item => ({ key: item.key, label: item.label, score: item.score, weight: item.weight, contribution: Math.round(item.weight * item.score) }))
    .sort((a, b) => b.contribution - a.contribution)
  const gaps = available
    .map(item => ({ key: item.key, label: item.label, score: item.score, loss: Math.round(item.weight * (100 - item.score)) }))
    .sort((a, b) => b.loss - a.loss)
  return { score, grade, coverage: Number(coverage.toFixed(2)), percentile, hit, p75, drivers: drivers.slice(0, 3), gaps: gaps.slice(0, 3) }
}

export function buildFloorChecks(deep, report) {
  const checks = []
  const loudness = deep?.loudness
  if (loudness?.integrated !== null && loudness?.integrated !== undefined) {
    const delta = Math.abs(loudness.integrated - loudness.target)
    checks.push({
      key: 'loudness', label: '响度', value: `${loudness.integrated.toFixed(1)} LUFS`, target: '-14 LUFS ±1',
      status: delta <= 1 ? 'ok' : delta <= 3 ? 'warn' : 'bad',
      note: '文章第 5 条底线：响度走极端（-7~-10 或 -29~-33 LUFS）是失误，不是风格。',
    })
  }
  if (loudness?.truePeakDb !== null && loudness?.truePeakDb !== undefined) {
    checks.push({
      key: 'true_peak', label: '真峰', value: `${loudness.truePeakDb.toFixed(1)} dBTP`, target: '≤ -1 dBTP',
      status: loudness.truePeakDb <= -1 ? 'ok' : 'bad',
      note: '峰值过 0 会爆音，文章把 ≤ -1 dBTP 作为技术底线。',
    })
  }
  if (deep?.black?.p1 !== null && deep?.black?.p1 !== undefined) {
    checks.push({
      key: 'black_p1', label: '黑位 p1', value: `${deep.black.p1} / 255`, target: '≤ 10 / 255',
      status: deep.black.p1 <= deep.black.target ? 'ok' : 'warn',
      note: '黑位抬高说明黑色发灰、褪色；文章示例里抬黑调色的版本播放低了近 9 倍（仅作观察）。',
    })
  }
  if (deep?.silence) {
    checks.push({
      key: 'tail_silence', label: '尾部静音', value: `${deep.silence.tailSeconds} 秒`, target: '结尾不出现 ≥2 秒死气',
      status: deep.silence.tailSeconds >= 2 ? 'bad' : 'ok',
      note: '文章「不要照抄」清单：约 5 秒黑底尾卡、结尾死气都掉分。',
    })
  }
  const layers = report?.shots?.[0] || {}
  const present = ['subtitles', 'typography', 'overlays', 'sound'].filter(key => typeof layers[key] === 'string' && layers[key].trim())
  checks.push({
    key: 'packaging', label: '包装齐备', value: present.length ? present.join('、') : '首镜未见包装层', target: '底线项',
    status: 'info',
    note: '文章发现 6：花字、贴纸、推近在爆款和冷门里都在用，只做底线与品牌审美，不算增长杠杆。',
  })
  return checks
}
