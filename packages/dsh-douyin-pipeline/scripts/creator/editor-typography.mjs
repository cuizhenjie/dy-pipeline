// Treat an emoji sequence as a single character. Favour natural word boundaries
// and punctuation, but still fit a long unbroken identifier into the safe area.
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const opening = /[《〈「『【（“‘({\[]$/u
const closing = /^[。，、！？：；）》〉」』】”’.,!?:;)}\]]/u
const stop = /[。，、！？：；.,!?:;]$/u

function balanced(ctx, text, width) {
  const units = [...graphemes.segment(text)]
  const boundaries = new Set([...words.segment(text)].map(w => w.index))
  const count = units.length
  const costs = Array(count + 1).fill(Infinity)
  const next = Array(count)
  costs[count] = 0
  for (let start = count - 1; start >= 0; start--) {
    const first = units[start].segment
    if (first === ' ') { costs[start] = costs[start + 1]; next[start] = start + 1; continue }
    let row = ''
    for (let end = start + 1; end <= count; end++) {
      const last = units[end - 1].segment
      row += last
      if (last === ' ') continue
      const used = ctx.measureText(row).width
      if (used > width && end > start + 1) break
      let cost = costs[end] + 1 + (1 - used / width) ** 2
      if (end < count && !boundaries.has(units[end].index)) cost += 0.32
      if (end < count && stop.test(last)) cost -= 0.14
      if (opening.test(last) || closing.test(first)) cost += 3
      if (end - start === 1 && count > 1) cost += 1.5
      if (cost < costs[start]) { costs[start] = cost; next[start] = end }
    }
  }
  const result = []
  for (let i = 0; i < count; i = next[i]) {
    const row = text.slice(units[i].index, units[next[i]]?.index ?? text.length).trim()
    if (row) result.push(row)
  }
  return result
}

export function layoutCaption(ctx, value, family, full) {
  const text = String(value).trim().replace(/\s+/gu, ' ')
  const width = full ? 572 : 560
  const maxHeight = full ? 690 : 409
  const largest = full ? 74 : 46
  let choice
  for (let size = largest; size >= 20; size -= 2) {
    ctx.font = '700 ' + size + 'px ' + family
    const leading = Math.round(size * 1.38)
    const length = ctx.measureText(text).width
    if (Math.ceil(length / width) * leading > maxHeight) continue
    const rows = balanced(ctx, text, width)
    if (rows.length * leading > maxHeight) continue
    if (!choice || rows.length < choice.rows.length) choice = { rows, size, leading, width }
    if (rows.length <= 1 || size <= choice.size * 0.91) break
  }
  if (!choice) throw Error('文字在画面内放不下，请缩短画面文字。')
  ctx.font = '700 ' + choice.size + 'px ' + family
  return choice
}
