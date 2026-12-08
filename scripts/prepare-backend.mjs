// 把 douyin-pipeline 的代码与生产依赖打进桌面端的 build/backend，
// 供 electron-builder 作为 extraResources 一起分发。
// 源目录优先使用 DSH_BACKEND_SOURCE 或同级 ../douyin-pipeline，
// 缺失时回退到仓库内嵌的 packages/douyin-pipeline-backend，保证 Windows/CI 独立可打包。
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const candidates = [
  process.env.DSH_BACKEND_SOURCE ? resolve(process.env.DSH_BACKEND_SOURCE) : null,
  join(repoRoot, '..', 'douyin-pipeline'),
  join(repoRoot, 'packages', 'douyin-pipeline-backend')
].filter(Boolean)

const source = candidates.find((dir) => existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'src', 'main.mjs')))
if (!source) {
  console.error('[backend] 未找到可用的 pipeline 源目录，已检查：', candidates.join(', '))
  process.exit(1)
}

const outRoot = join(repoRoot, 'build', 'backend')
const outPipeline = join(outRoot, 'pipeline')

rmSync(outPipeline, { recursive: true, force: true })
mkdirSync(outPipeline, { recursive: true })

for (const entry of ['src', 'package.json', 'package-lock.json', 'config.example.json', 'README.md', 'THIRD_PARTY_NOTICES.md', 'licenses']) {
  const from = join(source, entry)
  if (existsSync(from)) cpSync(from, join(outPipeline, entry), { recursive: true })
}

const modules = join(source, 'node_modules')
if (existsSync(join(modules, 'exceljs', 'package.json'))) {
  cpSync(modules, join(outPipeline, 'node_modules'), {
    recursive: true,
    filter: (item) => !/[\\/](?:\.bin|@types)(?:[\\/]|$)/.test(item)
  })
} else if (existsSync(join(outPipeline, 'package-lock.json'))) {
  console.log('[backend] 源目录无 node_modules，正在安装 pipeline 生产依赖…')
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  execFileSync(npmCmd, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: outPipeline,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })
} else {
  console.error('[backend] 缺少 node_modules 与 package-lock.json，无法准备生产依赖。')
  process.exit(1)
}

if (!existsSync(join(outPipeline, 'src', 'main.mjs')) || !existsSync(join(outPipeline, 'node_modules', 'exceljs', 'package.json'))) {
  console.error(`[backend] 校验失败：${outPipeline} 缺少入口或 exceljs 依赖。`)
  process.exit(1)
}

// Windows 必须用随包分发的独立 node.exe：复用 3COOL.exe 会锁住安装目录，
// 导致覆盖安装/自动更新报 Windows 错误码 80。交叉编译时下载同版本 win-x64。
const targetPlatform = process.env.DSH_BACKEND_TARGET || process.platform
const outRuntime = join(outRoot, 'runtime')
rmSync(outRuntime, { recursive: true, force: true })
let runtime = 'electron'
if (targetPlatform === 'win32') {
  const major = Number(process.versions.node.split('.')[0])
  if (major < 24) {
    throw new Error(
      `[backend] Windows 打包需要 Node >= 24（当前 ${process.versions.node}）：pipeline 依赖 node:sqlite，且需要同版本的独立 node.exe。`
    )
  }
  mkdirSync(outRuntime, { recursive: true })
  const destination = join(outRuntime, 'node.exe')
  const provided = (process.env.DSH_WIN_NODE_EXE || '').trim()
  if (provided) {
    copyFileSync(provided, destination)
  } else if (process.platform === 'win32') {
    if (process.versions.electron) {
      throw new Error('[backend] prepare-backend 必须用 node 运行（不能用 Electron），否则会复制错误的可执行文件。')
    }
    copyFileSync(process.execPath, destination)
  } else {
    const url = `https://nodejs.org/dist/v${process.versions.node}/win-x64/node.exe`
    console.log(`[backend] 下载 Windows Node 运行时：${url}`)
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`[backend] 下载 node.exe 失败：HTTP ${response.status}。可设置 DSH_WIN_NODE_EXE 指向本地 node.exe。`)
    }
    writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
  }
  runtime = 'node.exe'
}

// 安装包会带上 manifest.json。只记来源种类，不写构建机绝对路径。
function packagedSourceLabel(dir) {
  const resolved = resolve(dir)
  if (resolved === resolve(repoRoot, 'packages', 'douyin-pipeline-backend')) return 'packages/douyin-pipeline-backend'
  if (resolved === resolve(repoRoot, '..', 'douyin-pipeline')) return 'sibling:douyin-pipeline'
  if (process.env.DSH_BACKEND_SOURCE && resolve(process.env.DSH_BACKEND_SOURCE) === resolved) return 'DSH_BACKEND_SOURCE'
  return 'external'
}

const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
const sourceLabel = packagedSourceLabel(source)
writeFileSync(
  join(outRoot, 'manifest.json'),
  JSON.stringify({ source: sourceLabel, name: pkg.name, version: pkg.version, runtime, builtAt: new Date().toISOString() }, null, 2)
)

console.log(`[backend] 已准备 ${outRoot}（${pkg.name}@${pkg.version}，来源：${sourceLabel}，runtime=${runtime}）`)
