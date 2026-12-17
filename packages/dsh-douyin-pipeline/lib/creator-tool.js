import { api, truncate } from './pipeline.js'
import { blockedWords } from './creator-words.js'

const fields = {
  overview: [],
  trends: ['refresh'],
  create: ['title', 'breakdownId'],
  project: ['projectId'],
  handoff: ['projectId'],
  update_shot: ['projectId', 'shotIndex', 'changes', 'revision'],
  apply_breakdown_rhythm: ['projectId', 'breakdownId', 'revision'],
  save_template: ['projectId', 'name', 'description', 'tags', 'revision'],
  instantiate_template: ['templateId', 'title'],
  get_job: ['jobId'],
  cancel_job: ['jobId'],
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const shotChanges = ['role', 'seconds', 'copy', 'visual', 'materialId']

function oneLine(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max && !/[\u0000-\u001f\u007f]/u.test(value)
}

function validate(args) {
  if (!Object.prototype.hasOwnProperty.call(fields, args.action)) throw new Error('未知的创作操作')
  for (const key of Object.keys(args)) {
    if (key !== 'action' && !fields[args.action].includes(key)) throw new Error(`${args.action} 不接受 ${key}`)
  }
  if (args.action === 'create') {
    if (!oneLine(args.title, 120)) throw new Error('请提供 1 至 120 字的单行选题')
    if (args.breakdownId !== undefined && !uuid.test(args.breakdownId)) throw new Error('拆解记录 UUID 无效')
  } else if (['project', 'handoff'].includes(args.action) && !uuid.test(args.projectId)) {
    throw new Error('请提供完整项目 UUID')
  } else if (args.action === 'update_shot') {
    if (!uuid.test(args.projectId)) throw new Error('请提供完整项目 UUID')
    if (!Number.isInteger(args.shotIndex) || args.shotIndex < 0 || args.shotIndex > 11) throw new Error('镜头序号须为 0 至 11 的整数')
    if (!args.changes || typeof args.changes !== 'object' || Array.isArray(args.changes)) throw new Error('changes 需要对象')
    const keys = Object.keys(args.changes)
    if (!keys.length || keys.some(key => !shotChanges.includes(key))) throw new Error('changes 仅支持 role、seconds、copy、visual、materialId')
    if (args.changes.role !== undefined && !oneLine(args.changes.role, 20)) throw new Error('镜头作用需要 1 至 20 个字')
    if (args.changes.copy !== undefined && !oneLine(args.changes.copy, 100)) throw new Error('口播文案需要 1 至 100 个字')
    if (args.changes.visual !== undefined && !oneLine(args.changes.visual, 240)) throw new Error('画面说明需要 1 至 240 个字')
    if (args.changes.seconds !== undefined && (!Number.isFinite(args.changes.seconds) || args.changes.seconds < 0.5 || args.changes.seconds > 15 || !Number.isInteger(args.changes.seconds * 10))) {
      throw new Error('镜头时长须为 0.5 至 15 秒，最多一位小数')
    }
    if (args.changes.materialId !== undefined && args.changes.materialId !== null && !uuid.test(args.changes.materialId)) throw new Error('素材 UUID 无效')
    if (args.revision !== undefined && (!Number.isInteger(args.revision) || args.revision < 1)) throw new Error('revision 须为正整数')
  } else if (args.action === 'apply_breakdown_rhythm') {
    if (!uuid.test(args.projectId)) throw new Error('请提供完整项目 UUID')
    if (!uuid.test(args.breakdownId)) throw new Error('拆解记录 UUID 无效')
    if (args.revision !== undefined && (!Number.isInteger(args.revision) || args.revision < 1)) throw new Error('revision 须为正整数')
  } else if (args.action === 'save_template') {
    if (!uuid.test(args.projectId)) throw new Error('请提供完整项目 UUID')
    if (!oneLine(args.name, 60)) throw new Error('模板名称需要 1 至 60 个字')
    if (args.description !== undefined && typeof args.description !== 'string') throw new Error('模板说明需要文本')
    if (args.description !== undefined && args.description.length > 200) throw new Error('模板说明最多 200 字')
    if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.length > 8 || args.tags.some(tag => !oneLine(tag, 20)))) {
      throw new Error('模板标签最多 8 个，每个 1 至 20 个字')
    }
    if (args.revision !== undefined && (!Number.isInteger(args.revision) || args.revision < 1)) throw new Error('revision 须为正整数')
  } else if (args.action === 'instantiate_template') {
    if (!uuid.test(args.templateId)) throw new Error('请提供完整模板 UUID')
    if (args.title !== undefined && !oneLine(args.title, 120)) throw new Error('标题需要 1 至 120 个字')
  } else if (['get_job', 'cancel_job'].includes(args.action)) {
    if (!uuid.test(args.jobId)) throw new Error('请提供完整任务 UUID')
  }
}

function handoff({ id, title, revision, shots, brand }) {
  // 仅交接逐镜文字，不附带路径、原片、素材 ID 或账号上下文。
  const hasText = value => typeof value === 'string' && value.trim().length > 0
  if (!brand || ![brand.name, brand.product, brand.audience].every(hasText)
    || !Array.isArray(brand.avoid) || !brand.avoid.every(hasText)) {
    throw new Error('项目缺少完整的品牌快照，无法校验禁用词。请确认品牌档案后重新创建项目。')
  }
  if (!hasText(title) || shots.length > 12 || shots.some(shot => !shot ||
    ![shot.role, shot.visual, shot.copy].every(hasText))) throw new Error('请先补齐项目标题和每个分镜的用途、画面与口播。')
  const forbidden = blockedWords(brand, [
    brand.name, brand.audience, brand.product, title,
    ...shots.flatMap(shot => [shot.role, shot.visual, shot.copy]),
  ])
  if (forbidden.length) throw new Error('命中品牌禁用词「' + forbidden.join('、') + '」，请修改后再导出。')
  if (shots.some(({ seconds }) => !Number.isFinite(seconds) || seconds < 0.5 || seconds > 15 || !Number.isInteger(seconds * 10))) {
    throw new Error('请检查每镜时长，须为 0.5 至 15 秒，最多一位小数。')
  }
  const ticks = shots.reduce((sum, shot) => sum + Math.round(shot.seconds * 10), 0)
  if (!Number.isFinite(ticks) || ticks <= 0 || ticks > 450) throw new Error('请先检查项目时长')
  const durationSeconds = Math.max(2, Math.round(ticks / 10))
  let elapsed = 0
  const timeline = shots.map((shot, i) => {
    const start = elapsed * durationSeconds / ticks
    elapsed += Math.round(shot.seconds * 10)
    const end = elapsed * durationSeconds / ticks
    const visual = shot.visual.trim().replace(/[。.!！?？;；，,]+$/u, '')
    return `${i + 1}. ${start.toFixed(1)}–${end.toFixed(1)} 秒，${shot.role}。画面：${visual}。口播「${shot.copy.trim()}」`
  })
  return {
    projectId: id, revision, submitted: false,
    task: {
      model: 'happywan', ratio: '9:16', resolution: '720p', durationSeconds,
      prompt: [
        `为${brand.name}创作原创竖屏短片《${title}》。`,
        `受众：${brand.audience}。主推：${brand.product}。使用统一的产品外观、人物与光线，中文口播，收录环境音。`,
        '只根据下列分镜制作，不复制参考片的画面、字幕、人物或音乐，不添加未提供的产品功效与承诺。',
        ...(brand.styleNote ? [`风格锁定：${brand.styleNote}`] : []),
        ...timeline,
        ...(brand.avoid.length ? ['禁用表达：' + brand.avoid.join('、')] : []),
      ].join('\n'),
    },
  }
}

function projectPatch(project, shots) {
  return {
    revision: project.revision, title: project.title, shots,
    audioId: project.audioId ?? null, voiceId: project.voiceId ?? null, sfxId: project.sfxId ?? null,
    bgmVolume: project.bgmVolume ?? 0.5, subtitleStyle: project.subtitleStyle ?? 'none',
  }
}

async function run(args) {
  validate(args)
  if (args.action === 'overview') {
    const { brand, projects } = await api('GET', '/creator')
    const recent = projects.slice(0, 10).map(({ id, title, updatedAt, revision, output }) => ({
      id, title, updatedAt, revision, outputStatus: output?.status ?? null, outputRevision: output?.revision ?? null,
      outputAvailable: output?.status === 'completed' && output.available === true,
      outputStale: output != null && output.revision !== revision,
    }))
    return truncate(JSON.stringify({ brand, total: projects.length, projects: recent }))
  }
  if (args.action === 'trends') {
    const { status, updatedAt, items } = await api('GET', args.refresh ? '/creator/trends?refresh=1' : '/creator/trends')
    return truncate(JSON.stringify({ status, updatedAt, items: items.slice(0, 30) }))
  }
  if (args.action === 'get_job') {
    const { job } = await api('GET', `/creator/jobs/${args.jobId}`)
    if (!job || job.id !== args.jobId) throw new Error('无法核对任务，请稍后重试')
    return truncate(JSON.stringify({ job }))
  }
  if (args.action === 'cancel_job') {
    const { job } = await api('POST', `/creator/jobs/${args.jobId}/cancel`, {})
    if (!job || job.id !== args.jobId) throw new Error('无法核对任务，请稍后重试')
    return truncate(JSON.stringify({ job }))
  }
  if (args.action === 'instantiate_template') {
    const { project } = await api('POST', `/creator/templates/${args.templateId}/use`, args.title === undefined ? {} : { title: args.title.trim() })
    if (!uuid.test(project?.id) || !Array.isArray(project.shots) || !project.shots.length) throw new Error('无法核对新建项目，请稍后重试')
    return truncate(JSON.stringify({ id: project.id, project }))
  }
  const creating = args.action === 'create'
  const { project } = creating
    ? await api('POST', '/creator/projects', {
      title: args.title.trim(), source: { kind: 'manual', label: '对话选题' },
      ...(args.breakdownId ? { breakdownId: args.breakdownId } : {}),
    })
    : await api('GET', `/creator/projects/${args.projectId}`)
  if (!uuid.test(project?.id) || (!creating && project.id !== args.projectId)
    || !Array.isArray(project.shots) || !project.shots.length) {
    throw new Error('无法核对项目，请先查看最近项目，避免重复创建')
  }
  if (args.action === 'handoff') return truncate(JSON.stringify(handoff(project)))
  if (args.action === 'update_shot') {
    if (args.shotIndex >= project.shots.length) throw new Error('镜头序号超出范围，请先查看项目')
    if (args.revision !== undefined && project.revision !== args.revision) throw new Error('项目已在其他窗口更新，请先重新查看项目')
    const changes = { ...args.changes }
    for (const key of ['role', 'copy', 'visual']) if (typeof changes[key] === 'string') changes[key] = changes[key].trim()
    const shots = project.shots.map((shot, i) => (i === args.shotIndex ? { ...shot, ...changes } : shot))
    const result = await api('PATCH', `/creator/projects/${project.id}`, projectPatch(project, shots))
    if (!uuid.test(result.project?.id)) throw new Error('无法核对更新结果，请先查看项目')
    return truncate(JSON.stringify({ id: result.project.id, project: result.project }))
  }
  if (args.action === 'apply_breakdown_rhythm') {
    if (args.revision !== undefined && project.revision !== args.revision) throw new Error('项目已在其他窗口更新，请先重新查看项目')
    const result = await api('POST', `/creator/projects/${project.id}/adapt`, { revision: project.revision, breakdownId: args.breakdownId })
    if (!uuid.test(result.project?.id)) throw new Error('无法核对改编结果，请先查看项目')
    return truncate(JSON.stringify({ id: result.project.id, project: result.project }))
  }
  if (args.action === 'save_template') {
    if (args.revision !== undefined && project.revision !== args.revision) throw new Error('项目已在其他窗口更新，请先重新查看项目')
    const { template } = await api('POST', '/creator/templates', {
      projectId: project.id, revision: project.revision, name: args.name.trim(),
      description: (args.description ?? '').trim(), tags: args.tags ?? [],
    })
    if (!uuid.test(template?.id)) throw new Error('无法核对模板，请稍后重试')
    return truncate(JSON.stringify({ template }))
  }
  return truncate(JSON.stringify({ id: project.id, project }))
}

export function creatorTool(define) {
  return define('douyin_creator',
    '企业自媒体工作台。overview 读品牌与最近十个项目，仅 outputAvailable 为真且 outputStale 为假时才有当前版本可用成片。trends 读抖音热点，unavailable 时不得声称有实时数据。create 是真实动作，仅当用户明确要求时按选题新建本地项目，可参考已完成拆解的节奏。project 读项目与成片状态。update_shot 按镜头序号修改单个分镜（role、seconds、copy、visual、materialId），保存为新的项目版本；apply_breakdown_rhythm 用已完成拆解的切点节奏重排分镜；save_template 把当前项目存为可复用模板；instantiate_template 用模板新建本地项目；get_job 与 cancel_job 查询或取消合成/生图任务。handoff 只准备 HappyWan 文字任务，未外发、未提交或付费。素材和成片在工作台内处理。',
    {
      action: { type: 'string', enum: Object.keys(fields), description: '操作' },
      title: { type: 'string', maxLength: 120, description: 'create 必填，选题标题；instantiate_template 可选，覆盖模板名称' },
      breakdownId: { type: 'string', description: 'create 可选 / apply_breakdown_rhythm 必填，已完成视频拆解的 UUID' },
      projectId: { type: 'string', description: 'project、handoff、update_shot、apply_breakdown_rhythm、save_template 必填，项目 UUID' },
      revision: { type: 'integer', description: '可选，传入时校验项目版本，避免覆盖其他窗口的修改' },
      shotIndex: { type: 'integer', description: 'update_shot 必填，镜头序号（从 0 开始）' },
      changes: { type: 'object', description: 'update_shot 必填，可包含 role、seconds、copy、visual、materialId' },
      templateId: { type: 'string', description: 'instantiate_template 必填，模板 UUID' },
      name: { type: 'string', description: 'save_template 必填，模板名称' },
      description: { type: 'string', description: 'save_template 可选，模板说明' },
      tags: { type: 'array', items: { type: 'string' }, description: 'save_template 可选，最多 8 个标签' },
      jobId: { type: 'string', description: 'get_job、cancel_job 必填，任务 UUID' },
      refresh: { type: 'boolean', description: 'trends 可选，刷新实时热点' },
    }, ['action'], run)
}
