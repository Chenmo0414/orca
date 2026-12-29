import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export const PERSONAL_EDITION_ENV = 'ORCA_PERSONAL_EDITION'
export const PERSONAL_EDITION_VERSION_ENV = 'ORCA_PERSONAL_VERSION'
export const PERSONAL_EDITION_INSTALL_HOOKS_ENV = 'ORCA_PERSONAL_INSTALL_HOOKS'
export const PERSONAL_EDITION_DAEMON_HOST_DIR_ENV = 'ORCA_PERSONAL_DAEMON_HOST_DIR'
export const PERSONAL_EDITION_RUNTIME_PORT_ENV = 'ORCA_RUNTIME_PORT'
export const PERSONAL_SHARED_DATA_DIR_ENV = 'ORCA_PERSONAL_SHARED_DATA_DIR'
export const PERSONAL_SHARED_BACKUP_DIR_ENV = 'ORCA_PERSONAL_SHARED_BACKUP_DIR'
export const PERSONAL_SHARED_MIN_FREE_BYTES_ENV = 'ORCA_PERSONAL_SHARED_MIN_FREE_BYTES'
export const PERSONAL_SHARED_TAKEOVER_BOTS_ENV = 'ORCA_PERSONAL_SHARED_TAKEOVER_BOTS'

export const PERSONAL_EDITION_APP_ID = 'com.chenmo0414.orca-personal'
export const PERSONAL_EDITION_APP_NAME = 'Orca Personal'
export const PERSONAL_EDITION_DAEMON_HOST_ROOT = 'OrcaPersonal'
export const PERSONAL_EDITION_USER_DATA_DIR_NAME = 'OrcaPersonal'
export const PERSONAL_EDITION_DEFAULT_WS_PORT = 6868
export const PERSONAL_EDITION_SHARED_TAKEOVER_DEFAULT_WS_PORT = 6768

/**
 * Returns true when running as the self-maintained isolated personal edition.
 * Explicit env ('1'/'0') overrides packaged metadata so tests stay deterministic.
 */
export function isPersonalEdition(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env[PERSONAL_EDITION_ENV]
  if (flag === '1') {
    return true
  }
  if (flag === '0') {
    return false
  }
  return (
    process.platform === 'win32' &&
    /^Orca(?:Personal|Doubao)\.exe$/i.test(basename(process.execPath))
  )
}

export function getPersonalEditionVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env[PERSONAL_EDITION_VERSION_ENV]?.trim()
  if (fromEnv) {
    return fromEnv
  }
  const version = basename(dirname(process.execPath))
  return /^\d+\.\d+\.\d+-personal\.\d+$/.test(version) ? version : null
}

export function resolvePersonalDaemonHostRootDir(
  userDataPath: string,
  profileKey: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!isPersonalEdition(env)) {
    return null
  }
  const explicitHostDir = env[PERSONAL_EDITION_DAEMON_HOST_DIR_ENV]?.trim()
  if (explicitHostDir) {
    return join(explicitHostDir, profileKey)
  }
  const localAppData = env.LOCALAPPDATA
  if (typeof localAppData === 'string' && localAppData.length > 0) {
    return join(localAppData, PERSONAL_EDITION_DAEMON_HOST_ROOT, 'daemon-host-profiles', profileKey)
  }
  return join(userDataPath, 'daemon-host')
}

export function shouldAllowPersonalHookInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PERSONAL_EDITION_INSTALL_HOOKS_ENV] === '1'
}

export function getPersonalSharedDataDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isPersonalEdition(env)) {
    return null
  }
  const raw = env[PERSONAL_SHARED_DATA_DIR_ENV]?.trim()
  return raw ? resolve(raw) : null
}

export function isPersonalSharedMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return getPersonalSharedDataDir(env) !== null
}

/** True only in explicit opt-in Mode 3 (shared data + Bot/automation takeover). */
export function isPersonalSharedTakeoverMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPersonalSharedMode(env) && env[PERSONAL_SHARED_TAKEOVER_BOTS_ENV] === '1'
}

/** Mode 2 suppresses Bots/automations in memory; Mode 1 (isolated) and Mode 3 (takeover) allow them. */
export function shouldSuppressPersonalSharedBots(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPersonalSharedMode(env) && !isPersonalSharedTakeoverMode(env)
}

/** Redirects Personal's runtime userData dir to the shared root only in Mode 3 takeover. */
export function resolvePersonalSharedTakeoverTarget(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return isPersonalSharedTakeoverMode(env)
    ? resolvePersonalSharedTarget(baseDir, env, platform)
    : baseDir
}

/** Redirects only Personal's own runtime userData dir to the shared persistent root; leaves temp/test dirs untouched. */
export function resolvePersonalSharedTarget(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const sharedDir = getPersonalSharedDataDir(env)
  if (!sharedDir) {
    return baseDir
  }
  const runtimeRoot = env.ORCA_USER_DATA_PATH?.trim() || env.ORCA_DEV_USER_DATA_PATH?.trim()
  if (!runtimeRoot) {
    return baseDir
  }
  if (
    normalizePathForCompare(baseDir, platform) === normalizePathForCompare(runtimeRoot, platform)
  ) {
    return sharedDir
  }
  return baseDir
}

export function resolvePersonalEditionDefaultWsPort(
  env: NodeJS.ProcessEnv = process.env,
  options: { sharedTakeover?: boolean } = {}
): number {
  const raw = env[PERSONAL_EDITION_RUNTIME_PORT_ENV]?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
      return parsed
    }
  }
  return options.sharedTakeover
    ? PERSONAL_EDITION_SHARED_TAKEOVER_DEFAULT_WS_PORT
    : PERSONAL_EDITION_DEFAULT_WS_PORT
}

export function resolveDefaultPersonalUserDataDir(options: {
  appData: string
  execPath: string
  env?: NodeJS.ProcessEnv
}): string {
  const env = options.env ?? process.env
  const explicit = env.ORCA_USER_DATA_PATH?.trim() || env.ORCA_DEV_USER_DATA_PATH?.trim()
  if (explicit) {
    return resolve(explicit)
  }
  const portableCandidate = join(dirname(options.execPath), 'portable-data', 'user-data')
  if (existsSync(dirname(portableCandidate))) {
    return portableCandidate
  }
  return join(options.appData, PERSONAL_EDITION_USER_DATA_DIR_NAME)
}

function normalizePathForCompare(candidate: string, platform: NodeJS.Platform): string {
  const resolved = resolve(candidate).replace(/[\\/]+$/, '')
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSameOrInside(
  candidate: string,
  protectedRoot: string,
  platform: NodeJS.Platform
): boolean {
  const left = normalizePathForCompare(candidate, platform)
  const right = normalizePathForCompare(protectedRoot, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  return left === right || left.startsWith(`${right}${sep}`)
}

/**
 * Hard safety boundary preventing personal edition from reading or mutating official Orca state.
 */
export function assertPersonalUserDataIsolated(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const resolved = resolve(candidatePath)
  const protectedRoots: string[] = []
  if (env.APPDATA?.trim()) {
    protectedRoots.push(join(env.APPDATA.trim(), 'orca'))
  }
  if (env.LOCALAPPDATA?.trim()) {
    protectedRoots.push(join(env.LOCALAPPDATA.trim(), 'orca'))
  }
  const home = env.USERPROFILE?.trim() || env.HOME?.trim()
  if (home) {
    protectedRoots.push(join(home, '.orca'))
  }
  for (const root of protectedRoots) {
    if (isSameOrInside(resolved, root, platform)) {
      throw new Error(
        `[personal-edition] Refusing to use protected Orca directory (${resolved}); overlaps ${root}.`
      )
    }
  }
  return resolved
}
