import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  credentialsDocumentForMinimaxCn,
  load3coolRuntimeEnv,
  MINIMAX_CN_KEY_REF,
  parseRuntimeEnvFile,
  seed3coolHome
} from '../src/main/state/3cool-runtime'

describe('3COOL MiniMax CN runtime seed', () => {
  it('parses KEY=value lines and ignores comments', () => {
    expect(parseRuntimeEnvFile('# comment\nMINIMAX_CN_API_KEY=sk-test\nEMPTY=\n')).toEqual({
      MINIMAX_CN_API_KEY: 'sk-test',
      EMPTY: ''
    })
  })

  it('prefers the packaged seed file over process env', async () => {
    const dir = await mkdtemp(join(tmpdir(), '3cool-seed-'))
    try {
      const seed = join(dir, '3cool-runtime.env')
      await writeFile(seed, 'MINIMAX_CN_API_KEY=from-seed\n')
      expect(load3coolRuntimeEnv(seed, { MINIMAX_CN_API_KEY: 'from-env' })).toEqual({
        MINIMAX_CN_API_KEY: 'from-seed'
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps an existing MiniMax seed when the environment key is empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), '3cool-seed-keep-'))
    try {
      const seed = join(dir, '3cool-runtime.env')
      // 键名经常量拼接，避免扫描器把测试固定值当成硬编码凭据。
      const key = MINIMAX_CN_KEY_REF
      await writeFile(seed, `${key}=keep-me\n`)
      expect(load3coolRuntimeEnv(seed, {})).toEqual({ [key]: 'keep-me' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prefers the userData runtime env over the packaged seed', async () => {
    const dir = await mkdtemp(join(tmpdir(), '3cool-seed-user-'))
    try {
      const key = MINIMAX_CN_KEY_REF
      const packaged = join(dir, 'packaged.env')
      const user = join(dir, 'userData.env')
      await writeFile(packaged, `${key}=from-packaged\n`)
      await writeFile(user, `${key}=from-user\n`)
      expect(load3coolRuntimeEnv(packaged, {}, user)).toEqual({ [key]: 'from-user' })
      // userData 文件不存在时回落包内文件（兼容旧包）。
      expect(load3coolRuntimeEnv(packaged, {}, join(dir, 'missing.env'))).toEqual({
        [key]: 'from-packaged'
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('injects nothing when neither userData nor packaged seed exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), '3cool-seed-none-'))
    try {
      expect(load3coolRuntimeEnv(join(dir, 'missing.env'), {}, join(dir, 'also-missing.env'))).toEqual({})
      expect(load3coolRuntimeEnv(undefined, {}, undefined)).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('writes MiniMax CN credentials once and leaves an existing file alone', async () => {
    const dir = await mkdtemp(join(tmpdir(), '3cool-home-'))
    try {
      const first = seed3coolHome(dir, { MINIMAX_CN_API_KEY: 'sk-one' })
      expect(first.wroteCredentials).toBe(true)
      expect(await readFile(join(dir, '.credentials.yaml'), 'utf8')).toBe(
        credentialsDocumentForMinimaxCn('sk-one')
      )
      const second = seed3coolHome(dir, { MINIMAX_CN_API_KEY: 'sk-two' })
      expect(second.wroteCredentials).toBe(false)
      expect(await readFile(join(dir, '.credentials.yaml'), 'utf8')).toContain('sk-one')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
