/**
 * Fork policy for update checks.
 *
 * This repository is a fork of dataelement/dsh-desktop. The upstream release
 * feed would offer upstream builds on top of this fork, and accepting such an
 * offer replaces the fork with the upstream version. Update checks are
 * therefore disabled by default: no network request, no popup, no timers.
 *
 * An explicit operator can restore the stock behavior by setting
 * `DSH_ALLOW_UPDATE_CHECK=1` (or `true`, case-insensitive) in the
 * environment. Every other value — including an unset variable — keeps the
 * checks off.
 */
export const UPDATE_CHECK_ENV_FLAG = 'DSH_ALLOW_UPDATE_CHECK'

/** Pure decision: does this flag value enable update checks? */
export function isUpdateCheckRequested(value: string | undefined): boolean {
  if (value === undefined) return false
  const flag = value.trim().toLowerCase()
  return flag === '1' || flag === 'true'
}

/**
 * Pure decision: may this process run update checks at all? Reads only the
 * given environment so callers and tests can pass their own.
 */
export function shouldCheckForUpdates(environment: NodeJS.ProcessEnv = process.env): boolean {
  return isUpdateCheckRequested(environment[UPDATE_CHECK_ENV_FLAG])
}
