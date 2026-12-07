import { createRequire } from 'node:module'
import { installWindowsDirectoryInstaller } from './windows-directory-installer.mjs'

// 交叉编译（在 macOS 出 Windows 包）：npm run build 会按构建机平台（darwin）准备 Office
// payload，直接进 electron-builder 会被 afterPack 的 office 结构校验拒绝（manifest.platform
// darwin != win32，2026-12-07 实测）。这里重准备目标平台的 payload 后再打包。
if (process.platform !== 'win32') {
  const requestedArch = process.argv.includes('--arm64') ? 'arm64' : 'x64'
  const { prepareOfficeRuntime, officeTarget } = await import('./office-runtime/prepare.mjs')
  await prepareOfficeRuntime({ target: officeTarget('win32', requestedArch) }).catch((error) => {
    throw new Error(`Office runtime for the Windows target failed to prepare: ${error.message}\nIf the download cannot reach GitHub, retry with NODE_USE_ENV_PROXY=1.`, { cause: error })
  })
}

installWindowsDirectoryInstaller()
if (process.env.JSIGN_JAR || process.env.JSIGN_PIN_FILE) {
  if (!process.env.JSIGN_JAR || !process.env.JSIGN_PIN_FILE) {
    throw new Error('Incomplete Jsign environment for Windows installer packaging')
  }
  process.argv.push('--config.win.signtoolOptions.sign=./scripts/jsign-windows-hook.mjs')
}
const require = createRequire(import.meta.url)
require('electron-builder/cli.js')
