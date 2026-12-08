import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'

const read = path => readFile(new URL(`../dashboard/${path}`, import.meta.url), 'utf8')
const styles = await read('styles.css')
const report = await read('report.css')
const markup = (await Promise.all(['index.html', ...(await readdir(new URL('../dashboard/', import.meta.url))).filter(name => name.endsWith('.js')).map(read)])).join('\n')

// 展开分组规则（@media / @container），把样式表拆成「选择器 + 属性 + 值」的声明列表。
function declarations(css, file) {
  const out = []
  const walk = (text, group) => {
    let i = 0
    while (i < text.length) {
      const open = text.indexOf('{', i)
      if (open === -1) break
      const selector = text.slice(i, open).trim()
      let depth = 1
      let j = open + 1
      for (; j < text.length && depth; j++) {
        if (text[j] === '{') depth++
        else if (text[j] === '}') depth--
      }
      const body = text.slice(open + 1, j - 1)
      if (body.includes('{')) walk(body, selector)
      else for (const part of body.split(';')) {
        const colon = part.indexOf(':')
        if (colon === -1) continue
        const prop = part.slice(0, colon).trim().toLowerCase()
        const value = part.slice(colon + 1).trim()
        if (prop && value) out.push({ file, group, scope: selector, prop, value })
      }
      i = j
    }
  }
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ''), '')
  return out
}

const all = [...declarations(styles, 'styles.css'), ...declarations(report, 'report.css')]
const definitions = new Map()
for (const d of all) {
  if (!d.prop.startsWith('--')) continue
  if (!definitions.has(d.prop)) definitions.set(d.prop, [])
  definitions.get(d.prop).push(d)
}

const uses = text => [...text.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1])
const VAR = /var\(\s*(--[\w-]+)\s*(?:,([^()]*(?:\([^()]*\)[^()]*)*))?\)/g
const length = /^-?(\d+\.?\d*|\.\d+)(px|rem|em|vh|vw|dvw|dvh|%|pt|ch)$/
const colour = /^(#[\da-f]{3,8}|rgba?\(|hsla?\(|color\(|color-mix\(|light-dark\(|transparent|currentcolor|inherit)/i
const colourProperty = /^(color|background-color|caret-color|fill|stroke|(border|outline|text-decoration|text-emphasis|column-rule)(-(top|right|bottom|left|inline|block))?-color)$/
const lengthProperty = /^(padding|margin|gap|row-gap|column-gap|inset|top|right|bottom|left|width|min-width|max-width|height|min-height|max-height|(border|outline)(-(top|right|bottom|left|inline|block))?-(width|offset)|letter-spacing|word-spacing|text-indent|flex-basis|border-spacing|translate)$/

const DARK = 'body[data-theme="dark"]'

// 把令牌一路解析到基元值；未定义时退回声明里的回退值。scope 指定时优先取该作用域里的定义（深色主题）。
function resolve(name, scope = '', trail = []) {
  if (trail.includes(name)) return ''
  const candidates = definitions.get(name)
  if (!candidates) return ''
  const definition = candidates.find(d => !d.group && d.scope === scope) ?? candidates.find(d => !d.group) ?? candidates[0]
  return definition.value.replace(VAR, (match, inner, fallback) => resolve(inner, scope, [...trail, name]) || (fallback ?? '').trim())
}

const luminance = hex => {
  const [r, g, b] = hex.match(/[\da-f]{2}/gi).map(part => { const c = parseInt(part, 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }

test('design tokens are declared once per scope and every reference resolves', () => {
  const seen = new Set()
  for (const d of all) {
    if (!d.prop.startsWith('--')) continue
    const key = `${d.file} ${d.group} ${d.scope} ${d.prop}`
    assert.ok(!seen.has(key), `${d.prop} 在 ${d.file} 的「${d.group ? `${d.group} ` : ''}${d.scope}」里重复定义`)
    seen.add(key)
  }
  for (const d of all) for (const name of uses(d.value)) {
    assert.ok(definitions.has(name), `${d.file} 的「${d.scope}」引用了未定义的令牌 ${name}（${d.prop}: ${d.value}）`)
  }
  // 调色板与字号阶梯按参考规范原样保留（含暂未用到的档位），其余令牌没人用就不该留着。
  const referenceRamp = new Set(['--color-deep-iris', '--color-mauve-dust', '--color-pure-black', '--text-heading', '--leading-heading', '--text-heading-lg', '--leading-heading-lg', '--tracking-heading-lg', '--text-display', '--leading-display', '--tracking-display'])
  const unused = [...definitions.keys()].filter(name => !uses(markup).includes(name) && !uses(styles + report).includes(name) && !referenceRamp.has(name))
  assert.deepEqual(unused, [])
})

test('tokens resolve to the kind of value their property expects', () => {
  const problems = []
  for (const d of all) for (const [, name] of d.value.matchAll(VAR)) {
    const value = resolve(name)
    if (!value) continue
    const where = `${d.file} ${d.scope} { ${d.prop}: … ${name} → ${value} }`
    if (colourProperty.test(d.prop) && length.test(value)) problems.push(where)
    if (lengthProperty.test(d.prop) && colour.test(value)) problems.push(where)
  }
  assert.deepEqual(problems, [])
})

test('report view inherits the body text colour, not the body font size', () => {
  const shell = declarations(report, 'report.css').find(d => d.scope === '.review-shell' && d.prop === '--rv-body')
  assert.ok(shell, '.review-shell 应定义 --rv-body')
  assert.match(resolve('--rv-body'), /^#[\da-f]{6}$/i)
  assert.equal(resolve('--text-body'), '16px')
})

test('dark theme re-declares every alias that points at a primitive it overrides', () => {
  // 自定义属性在声明处解析定型：深色块只改基元时，:root 上指向它的别名仍是亮色值。
  const dark = all.filter(d => d.file === 'styles.css' && d.scope === DARK && !d.group)
  const overridden = new Set(dark.map(d => d.prop))
  const stale = all
    .filter(d => d.file === 'styles.css' && d.scope === ':root' && d.prop.startsWith('--') && uses(d.value).some(name => overridden.has(name)))
    .filter(d => !overridden.has(d.prop))
    .map(d => `${d.prop}: ${d.value}`)
  assert.deepEqual(stale, [])
  assert.equal(resolve('--danger'), '#b3261e')
  assert.equal(resolve('--danger', DARK), '#f0968f')
})

test('text, status colours and control boundaries meet AA contrast in both themes', () => {
  const surfaces = ['--surface-page', '--surface-sunken']
  const onTint = [['--success', '--success-bg'], ['--warning', '--warning-bg'], ['--danger', '--danger-bg'], ['--info-ink', '--surface-info'], ['--accent-ink', '--accent']]
  const failures = []
  for (const theme of ['', DARK]) {
    for (const ink of ['--text-primary', '--text-regular', '--text-secondary', '--text-muted']) for (const surface of surfaces) {
      if (contrast(resolve(ink, theme), resolve(surface, theme)) < 4.5) failures.push(`${theme || 'light'} ${ink} on ${surface}`)
    }
    for (const [ink, surface] of onTint) {
      if (contrast(resolve(ink, theme), resolve(surface, theme)) < 4.5) failures.push(`${theme || 'light'} ${ink} on ${surface}`)
    }
    for (const surface of surfaces) {
      if (contrast(resolve('--border-strong', theme), resolve(surface, theme)) < 3) failures.push(`${theme || 'light'} --border-strong on ${surface}`)
    }
  }
  assert.deepEqual(failures, [])
})
