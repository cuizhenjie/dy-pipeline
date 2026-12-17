// Clip free-form input without splitting the UTF-16 surrogate pair of an emoji.
export function clip(value, max) {
  const text = String(value || '').trim()
  if (text.length <= max) return text
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

export function parseWords(text) {
  const words = [...new Set(text.split(/[,，、;；\n]/u).map(word => word.trim()).filter(Boolean))]
  if (words.length > 12 || words.some(word => word.length > 30)) {
    throw Error('每组最多 12 个词，每个词不超过 30 个字符。')
  }
  return words
}

export function brandIdeas(brand) {
  const product = clip(brand.product, 46)
  const audience = clip(brand.audience, 40)
  const benefit = clip(brand.benefit, 56)
  const choices = [
    ['使用场景', audience && product ? audience + '第一次用' + product + '，先做什么？' : '第一次使用，先做什么？'],
    ['选购指南', product ? '选' + product + '，先问清这三个问题' : '选购前，先问清这三个问题'],
    ['产品体验', product && benefit ? product + '实际体验：' + benefit : product && audience ? '跟着' + audience + '体验一次' + product : '跟着目标客户体验一次'],
  ]
  return choices.map(([label, title]) => ({ title, source: { kind: 'brand', label } }))
}

function normalize(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
}

export function matchingWords(brand, query = '') {
  const terms = query.trim() ? [query.trim()] : [brand.product, ...(brand.keywords || []), brand.name]
  const words = [...new Set(terms.filter(Boolean))]
  return fields => {
    const text = fields.map(normalize).join('\n')
    return words.filter(term => text.includes(normalize(term)))
  }
}

export function fromTrend(item, brand, capturedAt) {
  const source = { kind: 'trend', label: clip(item.name, 160) }
  if (item.rank > 0) source.rank = item.rank
  if (item.index > 0) source.index = item.index
  if (capturedAt) source.capturedAt = capturedAt
  const topic = clip(item.name, 36)
  const audience = clip(brand.audience, 22)
  const product = clip(brand.product, 32)
  const title = /避坑|注意|买|选择|测评/.test(item.name)
    ? topic + '：' + audience + '选购' + product + '前，先问这三个问题'
    : /挑战|体验|打卡|日常|实测/.test(item.name)
      ? topic + '｜跟着' + audience + '体验一次' + product
      : '聊到' + topic + '，' + audience + '第一次用' + product + '要注意什么？'
  return { title, source }
}

// Keep the original reference on the project. Use only a short, relevant
// subject in the new opening, without share links, handles or calls to action.
function workTopic(caption, brand) {
  const clean = caption
    .replace(/(?:https?:\/\/|www\.|v\.douyin\.com\/)[^\s，。！？；、]+/giu, '\n')
    .replace(/[@＠][^\s，。！？；、#＃]+/gu, '\n')
  const fragments = clean.split(/[\r\n，。！？；：、|｜,;:!?#＃]+/u)
  const matches = matchingWords(brand)
  const brandLabels = new Set([normalize(brand.name), normalize(brand.product)])
  let best = '', bestScore = -Infinity
  for (const fragment of fragments) {
    const phrase = fragment.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
      .replace(/^(?:今天|这次)?(?:来聊聊|聊一聊|聊聊|分享一下|教你|带你了解)/u, '').trim()
    if (!/\p{L}.*\p{L}/u.test(phrase) || /复制|点击链接|打开抖音|点赞|收藏|关注我|上热门|热门推荐|转发给/.test(phrase)) continue
    const hits = matches([phrase])
    // A column heading or a bare product tag can be a brand match without
    // telling us what this particular video is about.
    const heading = /(?:日常|手记|笔记|日志|专栏|系列|小课堂|第[一二三四五六七八九十\d]+期)$/u.test(phrase)
    const bareTag = brandLabels.has(normalize(phrase))
    const question = /如何|怎么|怎样|为什么|多久|哪[个种里一步]|多少|能否|是否/u.test(phrase)
    const score = (hits.length && !bareTag && !heading ? 4 : 0)
      + (question ? 2 : 0) + (phrase.length >= 4 ? 2 : 0) + (phrase.length <= 18 ? 1 : 0)
      - (heading || bareTag ? 3 : 0)
    if (score > bestScore) { best = phrase; bestScore = score }
  }
  // Long captions often finish with the actual topic after a shared intro.
  if (best.length <= 18) return best
  const ending = best.slice(-10).replace(/^[\uDC00-\uDFFF]/u, '').trimStart()
  return clip(best, 8) + ending
}

export function fromWork(workId, caption, brand) {
  const text = String(caption || '').trim()
  const label = clip(text, 160) || '本地作品 ' + workId
  const topic = workTopic(text, brand)
  const audience = clip(brand.audience, 28)
  const product = clip(brand.product, 34)
  return {
    title: topic && normalize(topic) !== normalize(product)
      ? '聊聊「' + topic + '」：' + audience + '用' + product + '，最该注意哪一步？'
      : audience + '如何判断' + product + '是否适合自己？',
    source: { kind: 'work', label, workId },
  }
}

export function outputState(project) {
  const output = project.output
  if (!output) return '分镜草稿'
  if (output.revision !== project.revision) return '分镜已更新'
  if (output.status === 'completed') return output.available ? '已成片' : '成片已移除'
  if (output.status === 'failed') return '合成失败'
  return '合成中'
}
