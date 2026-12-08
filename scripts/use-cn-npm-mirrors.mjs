import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 只注入当前命令的环境，不执行 npm config set，也不改仓库根 .npmrc。
// 根 .npmrc 仍只有 legacy-peer-deps，因此 scripts/deploy/build.sh 的 npm ci
// 和 tag 发布 workflow（.github/workflows/release.yml）继续用锁文件里的默认地址。
//
// 对照本仓库锁定版本实际读取的变量（2026-12-08）：
// - npm ci：npm_config_registry。npm 10 的 replace-registry-host 默认是 npmjs，
//   会把锁文件里 registry.npmjs.org 的 resolved 改写到该 registry，integrity 仍校验。
// - Electron 44.7.0 install.js / @electron/get 5.1.0：npm_config_electron_mirror
//   优先于 ELECTRON_MIRROR。拼出来的地址是
//   ${mirror}v${version}/electron-v${version}-${platform}-${arch}.zip。
//   postinstall 的 `install-electron --no` 在该 install.js 里不会跳过下载。
// - electron-builder 26.15.3 getBinariesMirrorUrl：依次读
//   NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR、
//   npm_config_electron_builder_binaries_mirror、
//   npm_package_config_electron_builder_binaries_mirror、
//   ELECTRON_BUILDER_BINARIES_MIRROR。当前 package.json 没有 toolsets.nsis，
//   Windows 安装包走 legacy nsis-3.0.4.1 与 nsis-resources-3.4.1；
//   签名工具包是 winCodeSign-2.6.0。这三份在
//   https://npmmirror.com/mirrors/electron-builder-binaries/<name>/<file> 可访问。
// 不设置 ELECTRON_CUSTOM_DIR / ELECTRON_BUILDER_BINARIES_CUSTOM_DIR：
// npmmirror 与 GitHub releases 的目录布局一致，改目录会 404。
// Office runtime 的 Python 与 wheel 仍从 GitHub、files.pythonhosted.org 下载，不在这里。

export const CN_NPM_REGISTRY = 'https://registry.npmmirror.com'
export const CN_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
export const CN_ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'

export const cnNpmMirrorEnv = {
  npm_config_registry: CN_NPM_REGISTRY,
  npm_config_electron_mirror: CN_ELECTRON_MIRROR,
  ELECTRON_MIRROR: CN_ELECTRON_MIRROR,
  npm_config_electron_builder_binaries_mirror: CN_ELECTRON_BUILDER_BINARIES_MIRROR,
  ELECTRON_BUILDER_BINARIES_MIRROR: CN_ELECTRON_BUILDER_BINARIES_MIRROR
}

export function cnNpmMirrorEnvironment(base = process.env) {
  return { ...base, ...cnNpmMirrorEnv }
}

export function formatGithubEnv(env = cnNpmMirrorEnv) {
  let text = ''
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || /[\r\n]/u.test(value)) {
      throw new Error(`Refusing to emit GitHub env entry ${key}`)
    }
    text += `${key}=${value}\n`
  }
  return text
}

function usage() {
  console.error('Usage: node scripts/use-cn-npm-mirrors.mjs --github-env')
  console.error('       node scripts/use-cn-npm-mirrors.mjs -- <command> [args...]')
  console.error('Install: npm ci --userconfig .npmrc.cn')
  console.error('Package: npm run package:win:3cool:cn')
}

function quoteCmd(value) {
  if (value.length === 0) return '""'
  if (!/[\s"&|<>^%]/u.test(value)) return value
  return `"${value.replace(/"/gu, '""')}"`
}

function launch(file, args, env) {
  if (process.platform === 'win32') {
    // CreateProcess does not resolve npm.cmd. cmd.exe does. Arguments are quoted
    // before they are joined so a path with spaces cannot split the command.
    return spawn(quoteCmd(file), args.map(quoteCmd), {
      env,
      stdio: 'inherit',
      shell: true,
      windowsHide: true
    })
  }
  return spawn(file, args, { env, stdio: 'inherit' })
}

function runCli() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--github-env') {
    process.stdout.write(formatGithubEnv())
    return
  }
  const separator = args.indexOf('--')
  const command = separator === -1 ? [] : args.slice(separator + 1)
  const hasUnexpectedFlag = args.slice(0, Math.max(separator, 0)).some(arg => arg !== '--')
  const executable = command[0]
  if (separator === -1 || hasUnexpectedFlag || executable === undefined) {
    usage()
    process.exit(2)
  }
  const child = launch(executable, command.slice(1), cnNpmMirrorEnvironment())
  let settled = false
  child.on('error', error => {
    if (settled) return
    settled = true
    console.error(`use-cn-npm-mirrors: ${error.message}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (settled) return
    settled = true
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 1)
  })
}

const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) runCli()
