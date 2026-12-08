// 作品分析的数据编排层：取作品 / 账号 / 拆解报告 / 本地素材，算基线与指标，产出面板与模型共用的载荷。
import { cachedMediaMetrics } from './mediaMetrics.mjs'
import { MIN_BASELINE_SAMPLES as MIN_SAMPLES, PERCENTILE_MIN_SAMPLES as PERCENTILE_SAMPLES, buildFloorChecks, buildMetrics, buildViralRate, classifyOpening, pickBaseline } from './workAnalysis.mjs'

const notFound = message => Object.assign(new Error(message), { status: 404, code: 'analysis_target_not_found' })

// 同时接受 db.mjs 的封装对象与裸 DatabaseSync：封装对象的 .db 是底层句柄。
const handle = db => db.db ?? db

function readWorks(db, sql, ...values) {
  return handle(db).prepare(sql).all(...values)
}

export function loadSubject(db, { workId, breakdownId }) {
  const breakdown = breakdownId
    ? handle(db).prepare("SELECT id,work_id,download_id,title,status,created_at,report FROM video_breakdowns WHERE id=?").get(String(breakdownId))
    : null
  if (breakdownId && !breakdown) throw notFound('拆解记录不存在或已被删除。')
  const resolvedWorkId = workId || breakdown?.work_id || null
  const work = resolvedWorkId
    ? handle(db).prepare(`SELECT w.*, a.douyin_id, a.nickname AS account_nickname, a.follower_count
        FROM works w LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid WHERE w.aweme_id=?`).get(String(resolvedWorkId))
    : null
  if (resolvedWorkId && !work) throw notFound('作品不存在或已删除。')
  const report = breakdown?.report ? safeJson(breakdown.report) : null
  return { work: work || null, breakdown: breakdown || null, report, workId: resolvedWorkId }
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

export function loadBaselinePools(db, work) {
  const columns = 'w.aweme_id,w.caption,w.duration_seconds,w.play_count,w.digg_count,w.comment_count,w.collect_count,w.share_count,w.keyword,a.follower_count'
  const author = work?.author_sec_uid
    ? readWorks(db, `SELECT ${columns} FROM works w LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid WHERE w.author_sec_uid=? AND w.aweme_id<>?`, work.author_sec_uid, work.aweme_id)
    : []
  const keyword = work?.keyword
    ? readWorks(db, `SELECT ${columns} FROM works w LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid WHERE w.keyword=? AND w.aweme_id<>?`, work.keyword, work.aweme_id)
    : []
  const global = readWorks(db, `SELECT ${columns} FROM works w LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid`)
  return { author, keyword, global }
}

export function baselineHookPassRate(db, rows) {
  const ids = rows.map(row => row.aweme_id).filter(Boolean).slice(0, 200)
  if (!ids.length) return null
  const placeholders = ids.map(() => '?').join(',')
  const reports = handle(db).prepare(`SELECT work_id, report FROM video_breakdowns WHERE status='completed' AND work_id IN (${placeholders})`).all(...ids)
  let known = 0
  let pass = 0
  for (const row of reports) {
    const report = safeJson(row.report)
    const opening = classifyOpening(report?.shots?.[0]?.visual)
    if (opening === 'unknown') continue
    known += 1
    if (opening === 'face' || opening === 'event') pass += 1
  }
  return known >= 2 ? Math.round((pass / known) * 100) : null
}

export function findLocalMedia(db, { workId, breakdown }) {
  const row = breakdown?.download_id
    ? handle(db).prepare("SELECT download_id,file_path FROM media_downloads WHERE download_id=? AND status='completed' AND file_path IS NOT NULL").get(breakdown.download_id)
    : workId
      ? handle(db).prepare("SELECT download_id,file_path FROM media_downloads WHERE work_id=? AND status='completed' AND file_path IS NOT NULL ORDER BY updated_at DESC LIMIT 1").get(String(workId))
      : null
  return row?.file_path ? row : null
}

export async function buildAnalysis(db, { workId, breakdownId, dataDir, signal, deep = true } = {}) {
  const { work, breakdown, report, workId: resolvedWorkId } = loadSubject(db, { workId, breakdownId })
  const pools = loadBaselinePools(db, work)
  const baseline = pickBaseline(work || {}, pools)
  baseline.hookPassRate = baselineHookPassRate(db, baseline.rows)

  const media = findLocalMedia(db, { workId: resolvedWorkId, breakdown })
  let deepMetrics = null
  const warnings = []
  if (deep && media) {
    try {
      deepMetrics = await cachedMediaMetrics(media.file_path, { dataDir, signal })
    } catch (error) {
      warnings.push('深度指标计算失败：' + (error.message || '未知错误'))
    }
  } else if (deep) {
    warnings.push('本机没有这条作品/拆解对应的视频文件，响度、黑位、切点等深度指标不可得。')
  }

  const subject = {
    aweme_id: resolvedWorkId,
    caption: work?.caption || '',
    play_count: work?.play_count ?? null,
    digg_count: work?.digg_count ?? null,
    comment_count: work?.comment_count ?? null,
    collect_count: work?.collect_count ?? null,
    share_count: work?.share_count ?? null,
    duration_seconds: work?.duration_seconds ?? null,
    published_at: work?.published_at || null,
    keyword: work?.keyword || null,
    author_nickname: work?.author_nickname || work?.account_nickname || null,
    author_sec_uid: work?.author_sec_uid || null,
  }
  const followerCount = work?.follower_count ?? null
  const { metrics, baselinePerformance, performance } = buildMetrics({ subject, baseline, report, deep: deepMetrics, followerCount })
  const viralRate = buildViralRate(metrics, { performance, baselinePerformance, sampleSize: baseline.sampleSize })
  const floor = buildFloorChecks(deepMetrics, report)

  const notes = []
  if (!work) notes.push('这条拆解记录没有绑定本地作品，平台侧播放与互动数据不可得，爆款率只由内容侧指标估算。')
  if (baseline.weak) notes.push(`可比样本不足 ${MIN_SAMPLES} 条，基线已退到全库作品，爆款率的可比性有限。`)
  if (baseline.sampleSize && baseline.sampleSize < PERCENTILE_SAMPLES) notes.push(`基线只有 ${baseline.sampleSize} 条，样本不足以给出播放分位。`)

  return {
    subject: {
      ...subject,
      performance: performance.value,
      performanceKind: performance.kind,
      performanceLabel: performance.label,
      title: work?.caption?.slice(0, 60) || breakdown?.title || '未命名作品',
      url: work?.url || null,
      douyin_id: work?.douyin_id || null,
      followerCount,
      breakdownId: breakdown?.id || null,
      breakdownTitle: breakdown?.title || null,
    },
    baseline: {
      scope: baseline.scope,
      scopeLabel: baseline.scopeLabel,
      sampleSize: baseline.sampleSize,
      performanceKind: performance.kind,
      performanceLabel: performance.label,
      performanceMedian: medianSafe(baselinePerformance),
      performanceP75: viralRate.p75,
      hookPassRate: baseline.hookPassRate,
      note: '文章证据卫生：只在同一账号内比较，跨账号对比包装没有意义。',
    },
    metrics,
    floor,
    viralRate,
    deep: deepMetrics
      ? {
        available: true,
        file: deepMetrics.file,
        durationSeconds: deepMetrics.durationSeconds,
        loudness: deepMetrics.loudness,
        silence: deepMetrics.silence,
        cuts: deepMetrics.cuts,
        black: deepMetrics.black,
        cached: Boolean(deepMetrics.cached),
        notes: deepMetrics.notes || [],
      }
      : { available: false, reason: media ? '深度指标计算失败' : '本机没有对应视频文件' },
    evidence: {
      reportId: breakdown?.id || null,
      shotCount: report?.shots?.length || 0,
      source: report ? '拆解报告' : '无拆解证据',
    },
    warnings,
    notes,
    generatedAt: new Date().toISOString(),
  }
}

function medianSafe(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!list.length) return null
  const middle = Math.floor(list.length / 2)
  return list.length % 2 ? list[middle] : Number(((list[middle - 1] + list[middle]) / 2).toFixed(2))
}

export function comparisonPayload(analysis) {
  return {
    作品: {
      标题: analysis.subject.title,
      文案: analysis.subject.caption || '（无文案）',
      时长秒: analysis.metrics.find(item => item.key === 'duration_fit')?.value ?? null,
      表现口径: analysis.baseline.performanceLabel,
      表现值: analysis.subject.performance,
      播放: analysis.subject.play_count,
      点赞: analysis.subject.digg_count,
      评论: analysis.subject.comment_count,
      收藏: analysis.subject.collect_count,
      分享: analysis.subject.share_count,
      粉丝数: analysis.subject.followerCount,
      发布账号: analysis.subject.author_nickname,
    },
    基线: {
      范围: analysis.baseline.scopeLabel,
      样本量: analysis.baseline.sampleSize,
      表现口径: analysis.baseline.performanceLabel,
      表现中位: analysis.baseline.performanceMedian,
      表现P75: analysis.baseline.performanceP75,
      入点达标率: analysis.baseline.hookPassRate,
    },
    爆款率: {
      得分: analysis.viralRate.score,
      评级: analysis.viralRate.grade,
      覆盖度: analysis.viralRate.coverage,
      表现分位: analysis.viralRate.percentile,
      达到爆款线: analysis.viralRate.hit,
      短板: analysis.viralRate.gaps.map(item => item.label + '（丢分 ' + item.loss + '）'),
    },
    指标对照: analysis.metrics.map(item => ({
      指标: item.label,
      本条: item.display,
      基线: item.baselineDisplay,
      得分: item.score,
      说明: item.note,
    })),
    底线检查: analysis.floor.map(item => ({ 项: item.label, 实测: item.value, 目标: item.target, 状态: item.status })),
    深度指标: analysis.deep.available ? analysis.deep : null,
  }
}
