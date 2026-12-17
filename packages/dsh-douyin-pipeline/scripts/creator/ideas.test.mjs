import test from 'node:test'
import assert from 'node:assert/strict'
import { brandIdeas, clip, parseWords, matchingWords, fromTrend, fromWork, outputState } from './ideas.mjs'

const brand = { name: '漫游', product: '挂耳咖啡', audience: '露营新手', benefit: '随身携带', keywords: ['咖啡', 'Picnic'] }
test('品牌选题在空库中可用且区别于外部热榜，厚文本不超过 API 上限', () => {
  const ideas = brandIdeas(brand)
  assert.ok(ideas.every(item => item.source.kind === 'brand' && item.title.includes(brand.product)))
  assert.equal(new Set(ideas.map(item => item.title)).size, 3)
  assert.match(ideas.at(-1).title, /随身携带/)
  const long = { product: '豆'.repeat(100), audience: '人'.repeat(100), benefit: '轻'.repeat(160) }
  assert.ok(brandIdeas(long).every(item => item.title.length <= 120))
  assert.equal(clip('豆🫖茶茶', 3), '豆…')
})
test('热榜和本地作品带来源，不把未知排名或指数伪装成 0', () => {
  const capturedAt = '2026-12-13T01:00:00.000Z'
  const item = fromTrend({ name: '城市露营', rank: 1, index: 100 }, brand, capturedAt)
  assert.deepEqual(item.source, { kind: 'trend', label: '城市露营', rank: 1, index: 100, capturedAt })
  assert.deepEqual(fromTrend({ name: '热门', rank: 0, index: 0 }, brand).source, { kind: 'trend', label: '热门' })
  const work = fromWork('7123456789012345678', '测'.repeat(180), brand)
  assert.equal(work.source.workId, '7123456789012345678')
  assert.ok(work.title.length <= 120 && work.source.label.length <= 160)
})
test('关注词清洗、限量，品牌匹配有证据且不会拼接不同字段', () => {
  assert.deepEqual(parseWords('咖啡, 手冲，咖啡；牛奶、冷萃'), ['咖啡','手冲','牛奶','冷萃'])
  assert.throws(() => parseWords('字'.repeat(31)))
  assert.throws(() => parseWords(Array.from({length:13},(_,i) => String(i)).join(',')))
  assert.deepEqual(matchingWords(brand)(['P ＩCNIC', '挂耳 咖啡']), ['挂耳咖啡', '咖啡', 'Picnic'])
  assert.deepEqual(matchingWords(brand)(['咖', '啡']), [])
  assert.deepEqual(matchingWords(brand,'牛奶')(['咖啡']), [])
})
test('项目区分工作稿、过期与已删除的输出', () => {
  assert.equal(outputState({}), '分镜草稿')
  const project = { revision: 4, output: { revision: 4, status: 'completed', available: true } }
  assert.equal(outputState(project), '已成片')
  assert.equal(outputState({ ...project, revision: 5 }), '分镜已更新')
  assert.equal(outputState({ ...project, output: { ...project.output, available: false } }), '成片已移除')
})

test('本地对标提取具体主题，区分冲泡和保存，并保留来源', () => {
  const caption = '快收藏！\n@咖啡师 今天聊聊冰咖啡冲泡，注水时机要看这里 #咖啡 https://v.douyin.com/abc'
  const brew = fromWork('12345001', caption, brand)
  const store = fromWork('12345002', '咖啡保存，开封后怎样密封？ #咖啡', brand)
  assert.match(brew.title, /冰咖啡冲泡/)
  assert.match(store.title, /咖啡保存/)
  assert.notEqual(brew.title, store.title)
  assert.deepEqual(brew.source, { kind: 'work', label: caption, workId: '12345001' })
  for (const item of [brew, store]) {
    assert.ok(item.title.includes(brand.product) && item.title.includes(brand.audience))
    assert.doesNotMatch(item.title, /@|https|快收藏|注水时机|开封后|\n/)
  }
})
test('作品只有话题时可提取，纯链接、空内容和账号使用品牌兜底', () => {
  const title = caption => fromWork('12345001', caption, brand).title
  assert.match(title('#咖啡保存 #上热门'), /咖啡保存/)
  assert.match(title('＃冰咖啡冲泡＃'), /冰咖啡冲泡/)
  for (const caption of ['https://v.douyin.com/abc', 'www.example.com', '@账号 #上热门', '123 👍', undefined]) {
    assert.equal(title(caption), title(''))
  }
  const long = fromWork('12345001', '冰咖啡'.repeat(200), { ...brand, audience: '人'.repeat(100), product: '豆'.repeat(100) })
  assert.ok(long.title.length <= 100)
  assert.equal(long.source.label.length, 160)
})

test('相同栏目名下优先保留具体主题，避免栏目或品牌标签抢占选题', () => {
  const coffee = { ...brand, product: '咖啡' }
  for (const topic of ['冰咖啡冲泡', '咖啡保存']) {
    const caption = '咖啡日常｜' + topic + ' #咖啡 @账号'
    const idea = fromWork('12345001', caption, coffee)
    assert.ok(idea.title.includes(topic), idea.title)
    assert.doesNotMatch(idea.title, /咖啡日常|@账号/)
    assert.equal(idea.source.label, caption)
  }
  const camera = { ...brand, product: '运动相机', keywords: ['运动相机'] }
  const idea = fromWork('12345002', '运动相机手记｜夜间拍摄如何对焦？ #运动相机', camera)
  assert.match(idea.title, /夜间拍摄如何对焦/)
})
test('长单段保留开头和末尾的真实问题，截断处不切开代理对', () => {
  const prefix = '第一次在家里🫖用挂耳咖啡时朋友们常常会问到的实际问题是'
  for (const topic of ['冰咖啡冲泡', '咖啡保存']) {
    const idea = fromWork('12345001', prefix + topic + '？', brand)
    assert.match(idea.title, /第一次/)
    assert.ok(idea.title.includes(topic), idea.title)
    assert.ok(idea.title.isWellFormed() && idea.title.length <= 100)
  }
})
