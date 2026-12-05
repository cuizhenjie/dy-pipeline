import { describe, expect, it } from 'vitest'
import {
  isUpdateCheckRequested,
  shouldCheckForUpdates,
  UPDATE_CHECK_ENV_FLAG
} from '../src/main/update/update-check-policy'

describe('update check fork policy', () => {
  it('keeps update checks off by default', () => {
    expect(shouldCheckForUpdates({})).toBe(false)
    expect(isUpdateCheckRequested(undefined)).toBe(false)
  })

  it('enables checks only for DSH_ALLOW_UPDATE_CHECK=1 or true', () => {
    expect(shouldCheckForUpdates({ [UPDATE_CHECK_ENV_FLAG]: '1' })).toBe(true)
    expect(shouldCheckForUpdates({ [UPDATE_CHECK_ENV_FLAG]: 'true' })).toBe(true)
    expect(shouldCheckForUpdates({ [UPDATE_CHECK_ENV_FLAG]: 'TRUE' })).toBe(true)
    expect(shouldCheckForUpdates({ [UPDATE_CHECK_ENV_FLAG]: ' 1 ' })).toBe(true)
  })

  it('rejects every other flag value', () => {
    for (const value of ['0', 'false', 'yes', 'on', '', '2', 'enabled', '1x']) {
      expect(shouldCheckForUpdates({ [UPDATE_CHECK_ENV_FLAG]: value }), `value ${JSON.stringify(value)}`).toBe(false)
    }
  })

  it('reads the process environment by default', () => {
    const previous = process.env[UPDATE_CHECK_ENV_FLAG]
    try {
      delete process.env[UPDATE_CHECK_ENV_FLAG]
      expect(shouldCheckForUpdates()).toBe(false)
      process.env[UPDATE_CHECK_ENV_FLAG] = '1'
      expect(shouldCheckForUpdates()).toBe(true)
    } finally {
      if (previous === undefined) delete process.env[UPDATE_CHECK_ENV_FLAG]
      else process.env[UPDATE_CHECK_ENV_FLAG] = previous
    }
  })
})
