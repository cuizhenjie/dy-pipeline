// 爆款拆解页的结构化渲染。
// 结构与字段对齐 xianyu110/ecommerce-video-skills 的 viral-remake（8 维拆解 + 5-beat 节拍）、
// selling-point-storyboard（逐镜分镜表列）以及 claude-video /watch 的黄金前 3 秒与切点节奏可视条。
import { escapeHtml as esc } from './report-view.js'

export const BEATS = [
  { key: 'hook', label: 'Hook 抓停', hint: '前 1.5 秒有人脸或看得见的事件' },
  { key: 'problem', label: 'Problem 痛点', hint: '放大痛点或旧方案失败' },
  { key: 'solution', label: 'Solution 解法', hint: '方案、清单或机制亮相' },
  { key: 'proof', label: 'Proof 证明', hint: '能被看见的证明：演示、对比、细节' },
  { key: 'cta', label: 'CTA 行动号召', hint: '结尾引导：评论、关注、下期' },
]

const PATTERNS = {
  cta: /评论区|留言|下期|关注|私信|点赞|三连|主页|加微|下一集|收藏起来|点个/,
  proof: /对比|演示|实测|数据|案例|证据|实验|前后|验真|核验|检查|清单|流程|步骤|实测|亲测|试验/,
  solution: /方法|解决|建议|推荐|怎么|如何|原因|原理|机制|方案|技巧|要点|避坑|建议/,
  problem: /误区|踩坑|别再|不要|难|困扰|失败|问题|痛点|烦恼|很多人以为|注意/,
}

const HOOK_TYPES = [
  { key: '痛点提问', pattern: /是不是|有没有|为什么|怎么|？|吗/ },
  { key: '错误示范', pattern: /别再|千万别|不要|误区|踩坑/ },
  { key: '结果先行', pattern: /结果|居然|没想到|终于|居然还/ },
  { key: '数字', pattern: /\d|第一|三个|几点/ },
  { key: '反差', pattern: /其实|反而|不是.*而是|区别|不一样/ },
  { key: '场景代入', pattern: /当你在|每次|每次.*都/ },
  { key: '悬念', pattern: /最后|第[一二三]|关键|最重要/ },
]

const EMOTIONS = [
  { key: '吐槽避坑', pattern: /吐槽|避坑|别再|误区|坑/ },
  { key: '冷静讲解', pattern: /原理|机制|数据|逻辑/ },
  { key: '安利推荐', pattern: /推荐|建议|可以试试|值得/ },
  { key: '紧迫感', pattern: /赶紧|别错过|最后一天|限时|抓紧/ },
  { key: '轻松闲聊', pattern: /哈哈|其实吧|说白了/ },
]

export const clock = seconds => {
  if (!Number.isFinite(seconds)) return '—'
  const tenths = Math.round(Math.max(0, seconds) * 10)
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}

const textOf = shot => [shot?.visual, shot?.subtitles, shot?.typography, shot?.overlays, shot?.editing, shot?.sound].filter(value => typeof value === 'string' && value.trim()).join(' ')

export function renderCutRhythmBar(shots, duration, report = {}) {
  const list = Array.isArray(shots) ? shots : []
  if (!list.length) return ''
  const totalDur = Number.isFinite(duration) && duration > 0 ? duration : (list.at(-1)?.end || list.length)
  const avgSec = report.cutRhythm?.avgShotSeconds ?? Number((totalDur / list.length).toFixed(2))
  const goldenCuts = report.cutRhythm?.golden3sCuts ?? list.filter((s, idx) => idx > 0 && Number(s.start) <= 3.0).length
  const engineLabel = report.engine === 'watch-lite' ? 'Watch-Lite 纯 FFmpeg 抽帧' : report.engine === 'rea-video' ? 'Rea-Video 视听引擎' : '本地镜头拆解'

  const width = 600
  const height = 28
  const goldenWidth = Math.min(width, Math.max(20, Math.round((Math.min(3, totalDur) / totalDur) * width)))

  const segs = list.map((shot, idx) => {
    const s = Number.isFinite(shot.start) ? shot.start : 0
    const e = Number.isFinite(shot.end) ? shot.end : totalDur
    const x = Number(((s / totalDur) * width).toFixed(1))
    const w = Math.max(4, Number((((e - s) / totalDur) * width).toFixed(1)))
    const toneClass = idx === 0 ? 'rhythm-hook' : s < 3 ? 'rhythm-early' : idx % 2 === 0 ? 'rhythm-even' : 'rhythm-odd'
    return `<rect x="${x}" y="8" width="${w}" height="14" rx="2" class="rhythm-seg ${toneClass}"><title>镜头 ${idx + 1}: ${clock(s)}-${clock(e)}</title></rect>`
  }).join('')

  const ticks = list.slice(1).map((shot, idx) => {
    const x = Number(((Number(shot.start) / totalDur) * width).toFixed(1))
    return `<line x1="${x}" y1="4" x2="${x}" y2="25" class="rhythm-cut"><title>切点 #${idx + 1} @ ${clock(shot.start)}</title></line>`
  }).join('')

  const buttons = list.map((shot, idx) =>
    `<button type="button" class="rhythm-jump-btn" data-shot-jump="${idx}">${String(idx + 1).padStart(2, '0')} · ${clock(shot.start)}</button>`,
  ).join('')

  return `<section class="rhythm-card" aria-label="剪辑切点与黄金3秒节奏图">
    <div class="rhythm-head">
      <h3>切点节奏与黄金 3 秒锚点</h3>
      <div class="rhythm-stats">
        <span class="tag">${esc(engineLabel)}</span>
        <span class="tag">共 ${list.length} 镜</span>
        <span class="tag">平均 ${esc(avgSec)} 秒/镜</span>
        <span class="tag">前 3 秒 ${goldenCuts} 次换镜</span>
      </div>
    </div>
    <svg class="rhythm-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="全片时长 ${clock(totalDur)}，共 ${list.length} 个镜头切换">
      <rect x="0" y="2" width="${goldenWidth}" height="4" rx="2" class="rhythm-golden-zone"/>
      ${segs}
      ${ticks}
    </svg>
    <div class="rhythm-legend"><span>浅色顶条：黄金 0–3 秒抓停区</span><span>竖线：镜头切点</span></div>
    <div class="rhythm-jumps" role="group" aria-label="按时间跳镜">${buttons}</div>
  </section>`
}

export function deriveBeats(shots) {
  const list = Array.isArray(shots) ? shots : []
  if (!list.length) return []
  const total = list.length
  const beats = BEATS.map(beat => ({ ...beat, shots: [] }))
  list.forEach((shot, index) => {
    const text = textOf(shot)
    let key = null
    if (index === 0) key = 'hook'
    else if (index >= total - 1 && PATTERNS.cta.test(text)) key = 'cta'
    else {
      for (const candidate of ['cta', 'proof', 'solution', 'problem']) {
        if (PATTERNS[candidate].test(text)) { key = candidate; break }
      }
    }
    if (!key) key = index < total * 0.2 ? 'hook' : 'proof'
    beats.find(beat => beat.key === key).shots.push({ shot, index })
  })
  // 首镜永远是 Hook，尾镜永远收在 CTA 段里，避免节拍断裂。
  if (beats[0].shots.length === 0 && list.length) beats[0].shots.push({ shot: list[0], index: 0 })
  return beats.filter(beat => beat.shots.length).map(beat => {
    const first = beat.shots[0].shot
    const last = beat.shots[beat.shots.length - 1].shot
    return { ...beat, start: first?.start ?? null, end: last?.end ?? null, count: beat.shots.length }
  })
}

export function deriveHookType(shots) {
  const first = shots?.[0]
  const text = textOf(first)
  if (!text.trim()) return '未识别'
  for (const candidate of HOOK_TYPES) {
    if (candidate.pattern.test(text)) return candidate.key
  }
  return '直述开场'
}

export function deriveEmotion(shots) {
  const text = shots.map(textOf).join(' ')
  for (const candidate of EMOTIONS) {
    if (candidate.pattern.test(text)) return candidate.key
  }
  return '平铺直叙'
}

export function deriveDimensions({ shots = [], beats = [], duration = null, title = '' } = {}) {
  const list = Array.isArray(shots) ? shots : []
  const first = list[0] || {}
  const firstText = textOf(first)
  const overlayCount = list.filter(shot => typeof shot.typography === 'string' && shot.typography.trim()).length
  const subtitleCount = list.filter(shot => typeof shot.subtitles === 'string' && shot.subtitles.trim()).length
  const proofKinds = []
  if (list.some(shot => /对比|前后/.test(textOf(shot)))) proofKinds.push('对比')
  if (list.some(shot => /演示|操作|特写/.test(textOf(shot)))) proofKinds.push('演示')
  if (list.some(shot => /数据|案例|实测/.test(textOf(shot)))) proofKinds.push('口播数字/案例')
  if (list.some(shot => /场景|使用|日常/.test(textOf(shot)))) proofKinds.push('使用场景')
  const ctaHit = PATTERNS.cta.test(list.map(textOf).join(' '))
  const faceFirst = /脸|表情|眼睛|嘴|微笑|大笑|出镜|口播|人像/.test(firstText)
  const reusable = []
  const blocked = []
  if (/台标|角标|logo|品牌|明星|官方|节目组/.test(list.map(textOf).join(' '))) blocked.push('含品牌专属识别物（台标/角标/他人肖像），不可复用')
  if (/患者|病例|术前|术后|对比照/.test(list.map(textOf).join(' '))) blocked.push('含具体患者对比画面，不可复用')
  if (/第一|最有效|根治|永久|100%|国家级|最好/.test(list.map(textOf).join(' '))) blocked.push('出现绝对化或不可证实表述，复刻时必须替换')
  if (list.length >= 2) reusable.push('节拍结构与节奏（5-beat）可复用')
  if (faceFirst) reusable.push('首镜有人脸或可见事件的选入点方式可复用')
  if (overlayCount) reusable.push('花字作为标题版而非逐字重复的用法可复用')

  return [
    { name: '钩子类型', value: deriveHookType(list), reusable: 'yes', note: '文章发现 3：具体标题与开场比包装更能预测播放。' },
    { name: '前 3 秒画面', value: firstText ? (faceFirst ? '首镜有人脸/可见事件' : '首镜无明显人物或事件') + '：' + firstText.slice(0, 60) : '无首镜证据', reusable: faceFirst ? 'yes' : 'partial', note: '文章发现 2：前约 1.5 秒要有人脸或看得见的事件，剪辑里加不出来。' },
    { name: '节拍时间轴', value: beats.length ? beats.map(beat => `${beat.label}(${beat.count} 镜)`).join(' → ') : '无镜头证据', reusable: 'yes', note: '5-beat：Hook → Problem → Solution → Proof → CTA，节拍骨架可复用。' },
    { name: '情绪温度', value: deriveEmotion(list), reusable: 'partial', note: '情绪弧线可留，台词与画面要全部重写。' },
    { name: '花字/字幕节奏', value: `${overlayCount}/${list.length} 镜有花字，${subtitleCount}/${list.length} 镜有字幕`, reusable: 'partial', note: '文章发现 6：花字在爆款与冷门里都在用，只做底线与品牌审美。' },
    { name: '证明方式', value: proofKinds.length ? proofKinds.join('、') : '未识别到可视化证明', reusable: proofKinds.length ? 'yes' : 'no', note: '能演就不要只靠口播数字；缺证明画面等于没卖点。' },
    { name: 'CTA 形态', value: ctaHit ? '结尾有评论/关注/下期类引导' : '未识别到明确行动号召', reusable: 'yes', note: '文章：结尾不发硬广，用问题征集型评论 CTA 撬自然流量。' },
    { name: '可复用 vs 不可复用', value: reusable.length ? `可复用 ${reusable.length} 项${blocked.length ? `；不可复用 ${blocked.length} 项` : ''}` : '无可复用项', reusable: blocked.length ? 'no' : 'partial', note: blocked.length ? blocked.join('；') : '未发现品牌专属元素，但原片台词与画面仍不可搬运。' },
  ]
}

const REUSABLE_LABEL = { yes: '可复用', partial: '需改写', no: '不可复用' }

export function renderBeats(beats, { base = '' } = {}) {
  if (!beats.length) return ''
  const items = beats.map(beat => {
    const cover = beat.shots[0]?.shot?.frame
    const src = typeof cover === 'string' && /^[\w-]+\.jpe?g$/i.test(cover) ? `${base}/assets/${encodeURIComponent(cover)}` : ''
    return `<li class="beat-card">
      <div class="beat-head"><strong>${esc(beat.label)}</strong><small>${beat.start === null ? '—' : clock(beat.start)} – ${beat.end === null ? '—' : clock(beat.end)} · ${beat.count} 镜</small></div>
      <p class="beat-hint">${esc(beat.hint)}</p>
      ${src ? `<img class="beat-frame" loading="lazy" src="${esc(src)}" alt="${esc(beat.label)}首镜关键帧">` : ''}
    </li>`
  }).join('')
  return `<section class="breakdown-beats" aria-label="5-beat 节拍">
    <h3>节拍时间轴 · 5-beat</h3>
    <p class="helper">按镜头内容自动归类：Hook → Problem → Solution → Proof → CTA（对齐电商视频的 5-beat 节拍）。</p>
    <ol class="beat-strip">${items}</ol>
  </section>`
}

export function renderStoryboard(shots, { base = '' } = {}) {
  const list = Array.isArray(shots) ? shots : []
  if (!list.length) return ''
  const rows = list.map((shot, index) => {
    const frame = typeof shot.frame === 'string' && /^[\w-]+\.jpe?g$/i.test(shot.frame) ? `${base}/assets/${encodeURIComponent(shot.frame)}` : ''
    const cell = value => (typeof value === 'string' && value.trim() ? esc(value.trim()) : '<span class="muted-cell">无</span>')
    return `<tr>
      <td class="shot-index"><button type="button" data-shot-jump="${index}" aria-label="定位到第 ${index + 1} 个镜头">${String(index + 1).padStart(2, '0')}</button></td>
      <td class="mono">${clock(shot.start)} – ${clock(shot.end)}</td>
      <td class="shot-visual">${frame ? `<img loading="lazy" src="${esc(frame)}" alt="第 ${index + 1} 镜关键帧">` : '<small>无关键帧</small>'}<p>${cell(shot.visual)}</p></td>
      <td>${cell(shot.subtitles)}</td>
      <td>${cell(shot.typography)}</td>
      <td>${cell(shot.overlays)}</td>
      <td>${cell(shot.editing)}</td>
    </tr>`
  }).join('')
  return `<section class="breakdown-storyboard" aria-label="逐镜分镜表">
    <h3>逐镜分镜表</h3>
    <div class="table-wrap"><table>
      <thead><tr><th>#</th><th>时间</th><th>画面 / 素材</th><th>字幕 / 口播</th><th>花字</th><th>贴纸与音效</th><th>运镜</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="helper">列结构对齐电商视频分镜表：时间 / 画面 / 台词 / 字幕 / 花字 / 运镜；点镜号可定位到上方播放器。</p>
  </section>`
}

export function renderDimensions(dimensions) {
  if (!dimensions.length) return ''
  const rows = dimensions.map(item => `<tr>
    <td><strong>${esc(item.name)}</strong></td>
    <td>${esc(item.value)}</td>
    <td><span class="reuse-tag reuse-${item.reusable}">${REUSABLE_LABEL[item.reusable] || '—'}</span></td>
    <td class="dim-note">${esc(item.note)}</td>
  </tr>`).join('')
  return `<section class="breakdown-dimensions" aria-label="8 维拆解">
    <h3>8 维拆解 · 爆款结构复刻视角</h3>
    <div class="table-wrap"><table>
      <thead><tr><th>维度</th><th>本片</th><th>可复用？</th><th>说明</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`
}
