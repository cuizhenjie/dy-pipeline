// 后端运行环境诊断（doctor）：把「为什么管道起不来」拆成可读检查项，供设置页/恢复流程展示。
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'

export interface BackendDoctorCheck {
  id: string
  label: string
  ok: boolean
  detail: string
  hint?: string
}

export interface BackendDoctorReport {
  ok: boolean
  checks: BackendDoctorCheck[]
  generatedAt: string
}

export interface BinaryCheckResult {
  ok: boolean
  detail: string
}

export type BinaryChecker = (binary: string, args: string[], platform?: NodeJS.Platform) => BinaryCheckResult

export interface BackendEnvironmentInput {
  resourcesRoot: string
  runtimeRoot: string
  runtimePipeline: string
  configPath: string
  dataDir: string
  port: number
  pipelineNode?: string
  platform?: NodeJS.Platform
  binaryCheck?: BinaryChecker
}

const MIN_FREE_BYTES = 200 * 1024 * 1024

export const checkBinary: BinaryChecker = (binary, args, platform = process.platform) => {
  const names = platform === 'win32' ? [`${binary}.exe`, binary] : [binary]
  for (const name of names) {
    const result = spawnSync(name, args, { encoding: 'utf8', timeout: 5000 })
    if (result.error) continue
    if (result.status === 0) {
      const first = (String(result.stdout ?? result.stderr ?? '').split('\n')[0] ?? '').trim().slice(0, 120)
      return { ok: true, detail: first || name }
    }
  }
  return { ok: false, detail: '未找到或无法执行' }
}

export function inspectBackendEnvironment(input: BackendEnvironmentInput): BackendDoctorReport {
  const platform = input.platform ?? process.platform
  const binaryCheck = input.binaryCheck ?? checkBinary
  const checks: BackendDoctorCheck[] = []

  const bundledEntry = join(input.resourcesRoot, 'pipeline', 'src', 'main.mjs')
  checks.push({
    id: 'bundle',
    label: '内置管道资源',
    ok: existsSync(bundledEntry),
    detail: existsSync(bundledEntry) ? '已找到内置 pipeline' : `缺少 ${bundledEntry}`,
    hint: '执行 npm run backend:prepare 后重新打包'
  })

  const runtimeEntry = join(input.runtimePipeline, 'src', 'main.mjs')
  checks.push({
    id: 'runtime-pipeline',
    label: '运行时管道副本',
    ok: existsSync(runtimeEntry),
    detail: existsSync(runtimeEntry) ? '运行目录已就绪' : '运行目录尚未释放管道副本',
    hint: '首次启动或后端启动时会自动复制；若持续失败请查看磁盘权限'
  })

  const nodeCandidate = input.pipelineNode
    ?? (platform === 'win32' ? join(input.runtimeRoot, 'runtime', 'node.exe') : process.execPath)
  checks.push({
    id: 'runtime-node',
    label: '管道 Node 运行时',
    ok: Boolean(nodeCandidate) && existsSync(nodeCandidate as string),
    detail: nodeCandidate && existsSync(nodeCandidate) ? nodeCandidate : '未找到可用的 Node 运行时',
    hint: platform === 'win32' ? '请确认安装包包含 Windows 独立 node.exe（runtime/node.exe）' : '请重新安装应用'
  })

  let configOk = false
  let configDetail = '缺少 config.json'
  if (existsSync(input.configPath)) {
    try {
      JSON.parse(readFileSync(input.configPath, 'utf8'))
      configOk = true
      configDetail = '配置文件格式正常'
    } catch {
      configDetail = 'config.json 不是有效 JSON'
    }
  }
  checks.push({
    id: 'config',
    label: '管道配置',
    ok: configOk,
    detail: configDetail,
    hint: '启动后端或保存设置时会自动重建配置'
  })

  let dataOk = false
  let dataDetail = ''
  try {
    mkdirSync(input.dataDir, { recursive: true })
    accessSync(input.dataDir, constants.R_OK | constants.W_OK)
    dataOk = true
    dataDetail = '数据目录可读写'
    try {
      const stats = statfsSync(input.dataDir)
      const free = Number(stats.bavail) * Number(stats.bsize)
      if (Number.isFinite(free) && free >= 0) {
        if (free < MIN_FREE_BYTES) {
          dataOk = false
          dataDetail = `剩余空间不足（约 ${Math.round(free / 1024 / 1024)} MB）`
        } else {
          dataDetail += `，剩余约 ${Math.round(free / 1024 / 1024)} MB`
        }
      }
    } catch { /* 个别文件系统不支持 statfs，忽略剩余空间检查 */ }
  } catch {
    dataDetail = '无法创建或写入数据目录'
  }
  checks.push({
    id: 'data-dir',
    label: '数据目录',
    ok: dataOk,
    detail: dataDetail || input.dataDir,
    hint: '请检查目录权限或清理磁盘空间'
  })

  for (const tool of [
    { id: 'ffmpeg', label: 'FFmpeg', args: ['-version'] },
    { id: 'ffprobe', label: 'FFprobe', args: ['-version'] }
  ]) {
    const result = binaryCheck(tool.id, tool.args, platform)
    checks.push({
      id: tool.id,
      label: tool.label,
      ok: result.ok,
      detail: result.detail,
      hint: result.ok ? undefined : '请安装 FFmpeg 并确保 ffmpeg/ffprobe 在 PATH 中，或配置管道内置依赖'
    })
  }

  checks.push({
    id: 'port',
    label: '管道端口',
    ok: true,
    detail: `当前配置端口 ${input.port}（运行状态以健康检查为准）`
  })

  return {
    ok: checks.filter(check => check.id !== 'port').every(check => check.ok),
    checks,
    generatedAt: new Date().toISOString()
  }
}
