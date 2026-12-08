// 把 douyin-pipeline 的代码与生产依赖打进桌面端的 build/backend，
// 供 electron-builder 作为 extraResources 一起分发。
// 源目录默认为本仓库同级的 douyin-pipeline，可用 DSH_BACKEND_SOURCE 覆盖。
//
// Windows 额外复制一份独立 node.exe：pipeline 不能复用 3COOL.exe 以 Node 模式运行，
// 否则子进程会锁住安装目录，导致覆盖安装报 Windows 错误码 80。
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(process.env.DSH_BACKEND_SOURCE || join(repoRoot, '..', 'douyin-pipeline'))
const outRoot = join(repoRoot, 'build', 'backend')
const outPipeline = join(outRoot, 'pipeline')
const outRuntime = join(outRoot, 'runtime')

mkdirSync(outRoot, { recursive: true })

if (!existsSync(join(source, 'package.json')) || !existsSync(join(source, 'src', 'main.mjs'))) {
  const reason = `未找到 pipeline 源目录：${source}`
  writeFileSync(
    join(outRoot, 'manifest.json'),
    JSON.stringify({ skipped: true, reason, builtAt: new Date().toISOString() }, null, 2)
  )
  console.warn(`[backend] ${reason}`)
  console.warn('[backend] 跳过内置 backend；如需内置，请设置 DSH_BACKEND_SOURCE 指向 douyin-pipeline 仓库。')
  process.exit(0)
}

rmSync(outPipeline, { recursive: true, force: true })
rmSync(outRuntime, { recursive: true, force: true })
mkdirSync(outPipeline, { recursive: true })

for (const entry of ['src', 'package.json', 'config.example.json', 'README.md', 'THIRD_PARTY_NOTICES.md', 'licenses']) {
  const from = join(source, entry)
  if (existsSync(from)) cpSync(from, join(outPipeline, entry), { recursive: true })
}

const modules = join(source, 'node_modules')
if (existsSync(modules)) {
  cpSync(modules, join(outPipeline, 'node_modules'), {
    recursive: true,
    filter: (item) => !/[\\/](?:\.bin|@types)(?:[\\/]|$)/.test(item)
  })
} else {
  console.warn('[backend] 源目录缺少 node_modules；打包后的 pipeline 可能无法启动，请先在源目录执行 npm install。')
}

const targetPlatform = process.env.DSH_BACKEND_TARGET || process.platform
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
    // 在 macOS/Linux 上交叉编译 Windows 包：下载与构建机同版本的 win-x64 node.exe。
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

const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
writeFileSync(
  join(outRoot, 'manifest.json'),
  JSON.stringify(
    { source, name: pkg.name, version: pkg.version, runtime, builtAt: new Date().toISOString() },
    null,
    2
  )
)

console.log(`[backend] 已准备 ${outRoot}（${pkg.name}@${pkg.version}，runtime=${runtime}）`)
