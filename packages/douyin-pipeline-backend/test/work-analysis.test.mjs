import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMetrics, buildViralRate, classifyOpening, hookDensity, performanceOf, pickBaseline, ratioScore, scoreDuration, scoreTitle } from '../src/workAnalysis.mjs'

const work = (over = {}) => ({
  aweme_id: 'w1', caption: '张医生解释了这个方法，3 天见效', play_count: 1000, digg_count: 100, comment_count: 10,
  collect_count: 20, share_count: 5, duration_seconds: 45, keyword: '面部提升', author_sec_uid: 'sec-1',
  follower_count: 5000, ...over,
})

const pools = (author, keyword, global) => ({
  author: author.map(row => work(row)),
  keyword: keyword.map(row => work(row)),
  global: global.map(row => work(row)),
})

test('基线优先同账号，不足再回退同关键词，最后回退全库', () => {
  const many = Array.from({ length: 5 }, (_, index) => ({ aweme_id: 'a' + index, play_count: 1000 }))
  const two = Array.from({ length: 2 }, (_, index) => ({ aweme_id: 'b' + index, play_count: 1000 }))
  const one = [{ aweme_id: 'c0', play_count: 1000 }]
  const subject = { aweme_id: 'w1' }
  assert.equal(pickBaseline(subject, pools(many, many, many)).scope, 'author')
  assert.equal(pickBaseline(subject, pools(two, many, many)).scope, 'keyword')
  const fallback = pickBaseline(subject, pools(two, two, many))
  assert.equal(fallback.scope, 'global')
  assert.equal(fallback.fallback, true)
  assert.equal(fallback.weak, false)
  const thin = pickBaseline(subject, pools(two, two, two))
  assert.equal(thin.scope, 'global')
  assert.equal(thin.weak, true)
})

test('没有播放量时退回互动权重分做表现代理', () => {
  assert.equal(performanceOf(work({ play_count: 800 })).kind, 'play')
  const noPlay = performanceOf(work({ play_count: null, digg_count: 10, comment_count: 5, collect_count: 0, share_count: 0 }))
  assert.equal(noPlay.kind, 'engagement')
  assert.equal(noPlay.value, 10 + 5 * 2)
  assert.equal(performanceOf(work({ play_count: null, digg_count: 0, comment_count: 0, collect_count: 0, share_count: 0 })).kind, 'none')
})

test('赞率高的冷门不因赞率高而拿到更高爆款率', () => {
  const baselineRows = Array.from({ length: 10 }, (_, index) => ({ aweme_id: 'b' + index, play_count: 1000, digg_count: 50, comment_count: 10, collect_count: 10, share_count: 5, duration_seconds: 45, caption: '医生讲方法，3 天', follower_count: 5000 }))
  const baseline = { scope: 'author', scopeLabel: '同账号作品', rows: baselineRows, sampleSize: baselineRows.length, hookPassRate: null }
  const report = { shots: [{ visual: '医生出镜讲解，表情丰富' }], duration: 45 }
  const cold = { aweme_id: 'cold', caption: '医生讲方法，3 天', play_count: 100, digg_count: 60, comment_count: 0, collect_count: 0, share_count: 0, duration_seconds: 45 }
  const hot = { aweme_id: 'hot', caption: '医生讲方法，3 天', play_count: 9000, digg_count: 120, comment_count: 40, collect_count: 30, share_count: 60, duration_seconds: 45 }
  const coldMetrics = buildMetrics({ subject: cold, baseline, report, deep: null, followerCount: 5000 }).metrics
  const hotMetrics = buildMetrics({ subject: hot, baseline, report, deep: null, followerCount: 5000 }).metrics
  const coldRate = buildViralRate(coldMetrics, { performance: performanceOf(cold), baselinePerformance: baselineRows.map(row => row.play_count), sampleSize: baselineRows.length })
  const hotRate = buildViralRate(hotMetrics, { performance: performanceOf(hot), baselinePerformance: baselineRows.map(row => row.play_count), sampleSize: baselineRows.length })
  assert.ok(hotRate.score > coldRate.score, `爆款作品 ${hotRate.score} 应高于冷门 ${coldRate.score}`)
  assert.equal(coldMetrics.find(item => item.key === 'like_rate').score, null, '赞率不进入打分')
  assert.equal(coldMetrics.find(item => item.key === 'like_rate').group, 'diagnostic')
})

test('不可得指标被剔除，权重按比例重新分配并如实标注覆盖度', () => {
  const baselineRows = Array.from({ length: 6 }, (_, index) => ({ aweme_id: 'b' + index, play_count: 1000, digg_count: 50, comment_count: 10, collect_count: 10, share_count: 5, duration_seconds: 45, caption: '医生讲方法，3 天', follower_count: 5000 }))
  const baseline = { scope: 'author', scopeLabel: '同账号作品', rows: baselineRows, sampleSize: 6, hookPassRate: null }
  const subject = { aweme_id: 's', caption: '医生讲方法，3 天', play_count: 2000, digg_count: 60, comment_count: 12, collect_count: 10, share_count: 8, duration_seconds: 45 }
  const built = buildMetrics({ subject, baseline, report: null, deep: null, followerCount: 5000 })
  const rate = buildViralRate(built.metrics, { performance: performanceOf(subject), baselinePerformance: baselineRows.map(row => row.play_count), sampleSize: 6 })
  assert.ok(rate.coverage < 1, '入点与切镜不可得，覆盖度应小于 1')
  assert.ok(rate.coverage > 0.5)
  assert.equal(rate.percentile, 100)
  assert.equal(rate.hit, true)
})

test('可得指标不足一半时只报「证据不足」，不报爆款候选', () => {
  const baselineRows = Array.from({ length: 6 }, (_, index) => ({ aweme_id: 'b' + index, play_count: 1000, digg_count: 50, comment_count: 10, collect_count: 10, share_count: 5, duration_seconds: 45, caption: '医生讲方法，3 天', follower_count: 5000 }))
  const baseline = { scope: 'global', scopeLabel: '全库作品', rows: baselineRows, sampleSize: 6, hookPassRate: null }
  const subject = { aweme_id: 'thin', caption: '', play_count: 2000, digg_count: 0, comment_count: 0, collect_count: 0, share_count: 0, duration_seconds: 45 }
  const report = { shots: [{ visual: '医生出镜，表情丰富' }] }
  const built = buildMetrics({ subject, baseline, report, deep: null, followerCount: null })
  const rate = buildViralRate(built.metrics, { performance: performanceOf(subject), baselinePerformance: baselineRows.map(row => row.play_count), sampleSize: 6 })
  assert.ok(rate.coverage < 0.5, `覆盖度 ${rate.coverage} 应不足一半`)
  assert.equal(rate.grade, '证据不足')
})

test('样本不足时不给分位', () => {
  const rows = Array.from({ length: 3 }, (_, index) => ({ aweme_id: 'b' + index, play_count: 1000, digg_count: 10, comment_count: 1, collect_count: 1, share_count: 1, duration_seconds: 30, caption: 'x', follower_count: 100 }))
  const baseline = { scope: 'global', scopeLabel: '全库作品', rows, sampleSize: 3, hookPassRate: null }
  const subject = { aweme_id: 's', caption: 'x', play_count: 5000, digg_count: 10, comment_count: 1, collect_count: 1, share_count: 1, duration_seconds: 30 }
  const built = buildMetrics({ subject, baseline, report: null, deep: null, followerCount: 100 })
  const rate = buildViralRate(built.metrics, { performance: performanceOf(subject), baselinePerformance: rows.map(row => row.play_count), sampleSize: 3 })
  assert.equal(rate.percentile, null)
})

test('时长评分按文章甜区：≤90 秒最好，超过 135 秒明显掉分', () => {
  assert.equal(scoreDuration(30), 95)
  assert.equal(scoreDuration(85), 100)
  assert.equal(scoreDuration(120), 70)
  assert.equal(scoreDuration(160), 45)
  assert.equal(scoreDuration(400), 30)
  assert.equal(scoreDuration(null), null)
})

test('入点分类：人脸、可见事件、平淡、无证据', () => {
  assert.equal(classifyOpening('医生出镜，表情丰富'), 'face')
  assert.equal(classifyOpening('特写产品演示，手部操作'), 'event')
  assert.equal(classifyOpening('黑屏字幕卡'), 'plain')
  assert.equal(classifyOpening(''), 'unknown')
  assert.equal(classifyOpening('一些难以归类的画面'), 'unknown')
})

test('标题具体性与钩子密度：具名 + 数字 + 原话得高分，抽象口号低分', () => {
  const specific = scoreTitle('李医生说：3 天就能看出差别')
  const slogan = scoreTitle('真相其实很简单')
  assert.ok(specific > slogan, `${specific} 应大于 ${slogan}`)
  assert.equal(scoreTitle(''), null)
  assert.ok(hookDensity('李医生说：3 天见效') > 0)
  assert.equal(hookDensity(''), null)
})

test('倍数评分在 1 倍时居中，偏离单调', () => {
  assert.equal(ratioScore(1), 50)
  assert.ok(ratioScore(4) > ratioScore(1))
  assert.ok(ratioScore(0.25) < ratioScore(1))
  assert.equal(ratioScore(0), 0)
})
