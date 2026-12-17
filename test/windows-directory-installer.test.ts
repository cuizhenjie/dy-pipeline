import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertWindowsExecutable, directoryInstallSection, directoryInstallerExits, directoryInstallUtil } from '../scripts/windows-directory-installer.mjs'

const require = createRequire(import.meta.url)
const template = join(dirname(require.resolve('app-builder-lib/package.json')), 'templates', 'nsis', 'installSection.nsh')
const installUtil = join(dirname(require.resolve('app-builder-lib/package.json')), 'templates', 'nsis', 'include', 'installUtil.nsh')

describe('pinned NSIS directory transaction', () => {
  it('accepts Windows PE headers and rejects host binaries', () => {
    // Header validation is independent of the machine running the build.
    const pe = Buffer.alloc(0x48)
    pe.write('MZ')
    pe.writeUInt32LE(0x40, 0x3c)
    pe.write('PE\0\0', 0x40)
    pe.writeUInt16LE(0x14c, 0x44)
    expect(() => assertWindowsExecutable(pe)).not.toThrow()
    expect(() => assertWindowsExecutable(Buffer.from('Mach-O'))).toThrow('not a Windows PE')
    pe.writeUInt16LE(0xaa64, 0x44)
    expect(() => assertWindowsExecutable(pe)).toThrow('unsupported PE machine')
  })
  it('stages before app shutdown and promotes before registration', async () => {
    const source = await readFile(template, 'utf8')
    const adapted = directoryInstallSection(source)
    expect(adapted.indexOf('!insertmacro dshStageApplication'))
      .toBeLessThan(adapted.indexOf('!insertmacro CHECK_APP_RUNNING'))
    expect(adapted.indexOf('Call dshPromoteDirectories'))
      .toBeLessThan(adapted.indexOf('!insertmacro registryAddInstallInfo'))
    expect(adapted).not.toContain('SetOutPath $INSTDIR\n')
    expect(adapted).toContain('!macroundef uninstallOldVersion')
    expect(adapted).not.toContain('Call uninstallOldVersion')
    expect(adapted).not.toContain('!insertmacro installApplicationFiles\n!insertmacro registryAddInstallInfo')
    expect(directoryInstallerExits('Quit\n')).toContain('Call dshCleanupDirectories')
    const adaptedUtil = directoryInstallUtil(await readFile(installUtil, 'utf8'))
    expect(adaptedUtil).not.toContain('Function uninstallOldVersion')
    expect(adaptedUtil).not.toContain('Function GetInQuotes')
    expect(adaptedUtil).not.toContain('Function GetFileParent')
  })

  it('rejects a changed electron-builder template', () => {
    expect(() => directoryInstallSection('!include installer.nsh'))
      .toThrow('electron-builder NSIS template changed')
  })

  it('uses native Nsis7z extraction without directory staging for 3cool builds', async () => {
    const channelConfig = require('../electron-builder.3cool.cjs') as {
      nsis: { include?: string; artifactName?: string }
      win: { artifactName?: string; target?: Array<{ target: string; arch: string[] }> }
    }
    expect(channelConfig.nsis.include).toBe('build/installer-3cool.nsh')
    expect(channelConfig.nsis.artifactName).toBe('3cool-windows-${arch}-setup.${ext}')
    expect(channelConfig.win.artifactName).toBe('3cool-win-${arch}.${ext}')
    expect(channelConfig.win.target).toEqual(expect.arrayContaining([
      { target: 'nsis', arch: ['x64'] },
      { target: 'zip', arch: ['x64'] }
    ]))

    const installerScript = await readFile(join(process.cwd(), 'build', 'installer-3cool.nsh'), 'utf8')
    expect(installerScript).not.toContain('installer-directories.nsh')
    expect(installerScript).not.toContain('dsh-7za.exe')
    expect(installerScript).not.toContain('dshStageApplication')
    expect(installerScript).toContain('APP_EXECUTABLE_FILENAME')
    expect(installerScript).toContain('icacls')
    expect(installerScript).toContain('3cool-desktop\\desktop-service\\session.json')

    const winScript = await readFile(join(process.cwd(), 'scripts', 'electron-builder-windows.mjs'), 'utf8')
    expect(winScript).toContain('electron-builder\\.3cool\\.cjs')
    expect(winScript).toContain('ELECTRON_BUILDER_7Z_FILTER')
  })
})
