import { test } from 'node:test'
import assert from 'node:assert/strict'
import { layoutCaption } from './editor-typography.mjs'

function measurement() {
  return {
    font: '',
    measureText(s) {
      const size = Number(this.font.match(/(\d+)px/)[1])
      return { width: Array.from(s).reduce((w, c) => w + (c.codePointAt(0) < 128 ? .63 : 1), 0) * size }
    },
  }
}

test('the opening card balances the two clauses at the comma', () => {
  const result = layoutCaption(measurement(), '选户外折叠桌，先问清这三个问题', 'sans-serif', true)
  assert.deepEqual(result.rows, ['选户外折叠桌，', '先问清这三个问题'])
})

test('titles and transparent captions fit inside their boxes without dropping text', () => {
  for (const full of [true, false]) {
    for (const value of ['一'.repeat(100), 'W'.repeat(100), '你会选择什么？我们把时间、体积与价格放在一起看。', '先看这个☀️，再看这一幕！']) {
      const ctx = measurement()
      const { rows, width, leading } = layoutCaption(ctx, value, 'sans-serif', full)
      assert.equal(rows.join(''), value)
      assert.ok(rows.length * leading <= (full ? 690 : 409))
      assert.ok(rows.every(line => ctx.measureText(line).width <= width))
      assert.ok(rows.every(line => !/^[，。？！、]/u.test(line)))
    }
  }
})
