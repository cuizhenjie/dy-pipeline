import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generationTask } from './editor-handoff.mjs'

test('HappyWan handoff uses contiguous scaled timecodes, no binary references, and single punctuation', () => {
  const task = seconds => generationTask({ name: '松叶', product: '折叠桌', audience: '露营新人', avoid: ['最低价'] },
    { title: '先量尺寸', shots: seconds.map(t => ({ seconds: t, visual: '铺开桌面。', copy: '用尺子量。', role: '实拍', materialId: 'local-only' })) })
  for (const seconds of [[0.5], [0.5, 0.6, 0.6], [5.6, 10.5, 4.8], [15, 15, 15]]) {
    const { durationSeconds, prompt } = task(seconds)
    assert.equal(durationSeconds, Math.max(2, Math.round(seconds.reduce((a, b) => a + b))))
    const cuts = [...prompt.matchAll(/(\d+\.\d)–(\d+\.\d) 秒/gu)]
    assert.equal(cuts.length, seconds.length)
    assert.equal(cuts[0][1], '0.0')
    assert.equal(Number(cuts.at(-1)[2]), durationSeconds)
    for (let i = 1; i < cuts.length; i++) assert.equal(cuts[i - 1][2], cuts[i][1])
    assert.doesNotMatch(prompt, /local-only|。。/u)
  }
})

test('brand term matching handles empty libraries, width, case, whitespace and separate fields', async () => {
  const { blockedWords } = await import('../../lib/creator-words.js')
  const terms = { avoid: ['Top １', '最便宜', '保本'] }
  assert.deepEqual(blockedWords(undefined, ['最便宜']), [])
  assert.deepEqual(blockedWords(terms, ['ｔ ＯＰ\n1', '这里最　便 宜！', '保', '本']), ['Top １', '最便宜'])
  assert.deepEqual(blockedWords(terms, ['普通品牌', '清晰展示', undefined]), [])
})

test('HappyWan handoff blocks restricted language in every transmitted field', () => {
  const brand = { name: '松叶', product: '折叠桌', audience: '露营新人', avoid: ['TOP1'], benefit: 'TOP1' }
  const title = '收纳'
  const shot = { role: '起手', seconds: 3.4, visual: '展开画面', copy: '量一下桌边' }
  const blocked = 'ＴＯ ｐ　１'
  const check = (profile, topic, scene) => generationTask(profile, { title: topic, shots: [scene] })
  assert.doesNotThrow(() => check(brand, title, shot))
  for (const field of ['name', 'product', 'audience']) {
    assert.throws(() => check({ ...brand, [field]: blocked }, title, shot), /品牌禁用词「TOP1」/)
  }
  assert.throws(() => check(brand, blocked, shot), /品牌禁用词「TOP1」/)
  for (const field of ['role', 'visual', 'copy']) {
    assert.throws(() => check(brand, title, { ...shot, [field]: blocked }), /品牌禁用词「TOP1」/)
  }
})
