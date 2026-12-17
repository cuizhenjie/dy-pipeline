import { blockedWords } from '../../lib/creator-words.js'

// HappyWan expects whole seconds. Scale cumulative cut points so rounding
// cannot introduce gaps or make the last cut drift past the requested length.
export function generationTask(brand, { title, shots }) {
  const blocked = blockedWords(brand, [
    brand.name, brand.audience, brand.product, title, ...shots.flatMap(s => [s.role, s.visual, s.copy]),
  ])
  if (blocked.length) {
    throw Error('HappyWan 任务包含品牌禁用词「' + blocked.join('、') + '」。请检查选题和分镜，若命中的是品牌名称、受众或产品，请修改品牌档案后新建项目。')
  }
  const ticks = shots.reduce((sum, shot) => sum + Math.round(shot.seconds * 10), 0)
  const durationSeconds = Math.max(2, Math.round(ticks / 10))
  let elapsed = 0
  const at = () => (elapsed * durationSeconds / ticks).toFixed(1)
  const timeline = shots.map((shot, i) => {
    const from = at()
    elapsed += Math.round(shot.seconds * 10)
    const visual = shot.visual.trim().replace(/[。.!！?？;；，,]+$/u, '')
    return (i + 1) + '. ' + from + '–' + at() + ' 秒，' + shot.role + '。画面：' + visual + '。口播「' + shot.copy.trim() + '」'
  })
  const prompt = [
    '为' + brand.name + '创作原创竖屏短片《' + title + '》。',
    '受众：' + brand.audience + '。主推：' + brand.product + '。使用统一的产品外观、人物与光线，中文口播，收录环境音。',
    '只根据下列分镜制作，不复制参考片的画面、字幕、人物或音乐，不添加未提供的产品功效与承诺。',
    ...(brand.styleNote ? ['风格锁定：' + brand.styleNote] : []),
    ...timeline,
    ...(brand.avoid?.length ? ['禁用表达：' + brand.avoid.join('、')] : []),
  ].join('\n')
  return { model: 'happywan', ratio: '9:16', resolution: '720p', durationSeconds, prompt }
}
