const fs = require('node:fs')
const path = require('node:path')
const asar = require('@electron/asar')

// Harness loads the plugin from inside app.asar. Plain Node cannot resolve
// through the archive: createRequire() walks out of it into the build checkout,
// so the archive has to be read directly.
const PLUGIN = 'node_modules/dsh-douyin-pipeline'
const PLUGIN_SOURCE = path.join(__dirname, '..', 'packages', 'dsh-douyin-pipeline')
const PLUGIN_ROOT_FILES = ['package.json', 'cordis.patch.yml', 'LICENSE']
// Runtime trees, plus the font licences that have to travel with the fonts.
const PLUGIN_TREES = ['lib', 'dashboard', 'skills', 'licenses']
const BACKEND_FILES = ['src/main.mjs', 'node_modules/exceljs/package.json']

// The app must never ship runtime secrets: the seed env file stays on the
// build machine (build/3cool-runtime.env is only read there). Bare key names
// do appear legitimately inside bundled code (env-var lookups such as
// `env: ["MINIMAX_CN_API_KEY"]`), so the gate scans for the assignment shape
// `MINIMAX_CN_API_KEY=` plus the seed file name itself, across the whole app
// output tree, without shelling out (CI runs on Windows).
const SECRET_ENV_FILE_NAME = '3cool-runtime.env'
const SECRET_SCAN_CHUNK_BYTES = 4 * 1024 * 1024

/** Sequential chunked scan with overlap so 400 MB+ archives stream without a full read. */
function containsSecretAssignment(file, pattern) {
  const fd = fs.openSync(file, 'r')
  try {
    const overlap = pattern.length - 1
    const chunk = Buffer.alloc(SECRET_SCAN_CHUNK_BYTES)
    let carry = Buffer.alloc(0)
    for (;;) {
      const bytes = fs.readSync(fd, chunk, 0, SECRET_SCAN_CHUNK_BYTES, null)
      if (bytes <= 0) return false
      const segment = carry.length > 0
        ? Buffer.concat([carry, chunk.subarray(0, bytes)])
        : chunk.subarray(0, bytes)
      if (segment.includes(pattern)) return true
      carry = Buffer.from(chunk.subarray(Math.max(0, bytes - overlap), bytes))
      if (bytes < SECRET_SCAN_CHUNK_BYTES) return false
    }
  } finally {
    fs.closeSync(fd)
  }
}

function verifyNoRuntimeSecrets(appRoot, keyName = 'MINIMAX_CN_API_KEY') {
  const pattern = Buffer.from(`${keyName}=`, 'latin1')
  const violations = []
  const pending = [appRoot]
  while (pending.length > 0) {
    const current = pending.pop()
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        pending.push(full)
      } else if (entry.isFile()) {
        if (entry.name === SECRET_ENV_FILE_NAME) {
          violations.push(`${full} (${SECRET_ENV_FILE_NAME} must stay on the build machine)`)
        } else if (containsSecretAssignment(full, pattern)) {
          violations.push(`${full} (contains a ${keyName}= secret assignment)`)
        }
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Packaged app must not contain runtime secrets:\n  ${violations.join('\n  ')}`)
  }
}

function sourceFiles(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) return sourceFiles(root, relative)
    return entry.isFile() ? [relative] : []
  })
}

/**
 * asar's getFile splits the lookup on `path.sep` only. `listPackage` builds
 * those paths with `path.join`, so a Windows archive listing is backslashes.
 * A forward-slash lookup then misses `package.json` and throws "was not found".
 */
function asarStatPath(relative, separator = path.sep) {
  return relative.split('/').join(separator)
}

/** Whether the archive holds `relative` as its own regular file. */
function packedFile(entries, archive, relative) {
  if (!entries.has(relative)) return false
  let info
  try {
    info = asar.statFile(archive, asarStatPath(relative), false)
  } catch {
    return false
  }
  if (!info || info.link !== undefined || !('size' in info)) return false
  const unpacked = path.join(`${archive}.unpacked`, ...relative.split('/'))
  return !info.unpacked || fs.existsSync(unpacked)
}

function verifyPackagedBackendLayout(resourcesDir, pluginSource = PLUGIN_SOURCE) {
  const backend = path.join(resourcesDir, 'backend', 'pipeline')
  for (const relative of BACKEND_FILES) {
    if (!fs.existsSync(path.join(backend, relative))) {
      throw new Error(`Packaged backend file is missing: ${path.join(backend, relative)}`)
    }
  }

  const archive = path.join(resourcesDir, 'app.asar')
  const entries = new Set(
    asar.listPackage(archive, { isPack: false }).map((entry) => entry.replace(/^[\\/]/u, '').replace(/\\/gu, '/'))
  )
  const expected = [
    ...PLUGIN_ROOT_FILES,
    ...PLUGIN_TREES.flatMap((tree) => sourceFiles(path.join(pluginSource, tree)).map((relative) => `${tree}/${relative}`))
  ]
  const missing = expected.filter((relative) => !packedFile(entries, archive, `${PLUGIN}/${relative}`))
  if (missing.length > 0) {
    throw new Error(`dsh-douyin-pipeline files missing from app.asar (not packaged, or packaged as a link):\n  ${missing.join('\n  ')}`)
  }

  const skills = fs.readdirSync(path.join(pluginSource, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).length
  console.log(`Packaged douyin-pipeline backend and dsh-douyin-pipeline plugin (${skills} skills) passed`)
}

function verifyPackagedBackend(context) {
  const product = context.packager.appInfo.productFilename
  const resourcesDir = context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas'
    ? path.join(context.appOutDir, `${product}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources')
  verifyPackagedBackendLayout(resourcesDir)
  verifyNoRuntimeSecrets(context.appOutDir)
  console.log('Packaged app tree contains no runtime secrets')
}

module.exports = { asarStatPath, verifyPackagedBackend, verifyPackagedBackendLayout, verifyNoRuntimeSecrets }
