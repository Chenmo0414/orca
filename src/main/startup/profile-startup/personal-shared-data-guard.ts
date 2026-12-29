import { errorMessage } from '#shared/errors/error-message'
// Fail-closed mutual exclusion, maintenance fence, schema/in-flight checks, and backup for shared modes.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isProcessAlive } from '../../daemon/endpoint/identity/daemon-process-inspection'
import { acquireOrcadInstanceLock } from '../../orcad/instance-lock/orcad-instance-lock'
import type { OrcadInstanceLock } from '../../orcad/instance-lock/orcad-instance-lock-hold'
import {
  acquireProfileStateRuntimeAdmission,
  type ProfileStateRuntimeAdmission
} from '../../persistence/profile-state/access/profile-state-access'
import { SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE } from '#shared/app-lifecycle/launch/single-instance-exit-code'
import {
  PERSONAL_SHARED_BACKUP_DIR_ENV,
  PERSONAL_SHARED_MIN_FREE_BYTES_ENV,
  isPersonalSharedTakeoverMode
} from '#shared/app-lifecycle/identity/personal-edition'
import { backupSharedDataRoot } from './personal-shared-data-backup'
import { checkSharedSchemas, checkTakeoverInFlightWork } from './personal-shared-data-preflight'

const DEFAULT_BACKUP_MARGIN_BYTES = 256 * 1024 * 1024

export type PersonalSharedDataGuardResult =
  | {
      ok: true
      lock: OrcadInstanceLock
      admission: ProfileStateRuntimeAdmission
      sharedDataDir: string
      backupPath: string | null
      takeoverBots: boolean
    }
  | {
      ok: false
      code:
        | 'invalid_shared_dir'
        | 'maintenance_active'
        | 'lock_held'
        | 'schema_incompatible'
        | 'inflight_work_active'
        | 'insufficient_disk_space'
        | 'backup_failed'
      exitCode: number
      diagnostic: string
    }

const norm = (p: string): string => {
  const r = resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? r.toLowerCase() : r
}

function overlaps(a: string, b: string): boolean {
  const sep = process.platform === 'win32' ? '\\' : '/'
  const na = norm(a)
  const nb = norm(b)
  return na === nb || na.startsWith(`${nb}${sep}`) || nb.startsWith(`${na}${sep}`)
}

function hasLiveMaintenanceOwner(sharedDataDir: string): string | null {
  const maintDir = join(sharedDataDir, '.profile-state-access', 'maintenance')
  if (!existsSync(maintDir)) {
    return null
  }
  try {
    for (const entry of readdirSync(maintDir)) {
      if (!entry.endsWith('.owner')) {
        continue
      }
      const raw: { pid?: number } = JSON.parse(readFileSync(join(maintDir, entry), 'utf8'))
      if (typeof raw.pid !== 'number' || isProcessAlive(raw.pid)) {
        return `Profile-state maintenance owner is active in ${maintDir} (pid ${raw.pid ?? 'unknown'}).`
      }
    }
  } catch (error) {
    return `Profile-state maintenance state unverifiable: ${errorMessage(error)}`
  }
  return null
}

function readActiveProfileId(sharedDataDir: string): string {
  const indexPath = join(sharedDataDir, 'orca-profile-index.json')
  if (!existsSync(indexPath)) {
    return 'local-default'
  }
  try {
    const parsed: { activeProfileId?: unknown } = JSON.parse(readFileSync(indexPath, 'utf8'))
    return typeof parsed.activeProfileId === 'string' && parsed.activeProfileId.trim()
      ? parsed.activeProfileId.trim()
      : 'local-default'
  } catch {
    return 'local-default'
  }
}

export function acquirePersonalSharedDataGuard(options: {
  runtimeUserDataDir: string
  sharedDataDir: string
  version: string
  env?: NodeJS.ProcessEnv
  onExclusivityLost: () => void
}): PersonalSharedDataGuardResult {
  const env = options.env ?? process.env
  const takeoverBots = isPersonalSharedTakeoverMode(env)
  const sharedDir = resolve(options.sharedDataDir)
  if (!existsSync(sharedDir) || !statSync(sharedDir).isDirectory()) {
    return {
      ok: false,
      code: 'invalid_shared_dir',
      exitCode: 1,
      diagnostic: `Shared data directory does not exist: ${sharedDir}`
    }
  }
  if (overlaps(options.runtimeUserDataDir, sharedDir)) {
    return {
      ok: false,
      code: 'invalid_shared_dir',
      exitCode: 1,
      diagnostic: `Personal runtime userData (${options.runtimeUserDataDir}) must be isolated from shared data directory (${sharedDir}).`
    }
  }
  const maintReason = hasLiveMaintenanceOwner(sharedDir)
  if (maintReason) {
    return {
      ok: false,
      code: 'maintenance_active',
      exitCode: SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE,
      diagnostic: maintReason
    }
  }
  let lock: OrcadInstanceLock
  try {
    // role: 'orcad' ensures unmodified official Orca (role: 'desktop') honors this lock without stealing it.
    lock = acquireOrcadInstanceLock(sharedDir, {
      role: 'orcad',
      enforcePrivateDataRoot: false,
      version: () => `${takeoverBots ? 'personal-takeover' : 'personal-shared'}:${options.version}`,
      onExclusivityLost: options.onExclusivityLost
    })
  } catch (error) {
    const detail = errorMessage(error)
    return {
      ok: false,
      code: 'lock_held',
      exitCode: SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE,
      diagnostic: `[personal-shared] Shared data directory is locked by another Orca instance: ${detail}`
    }
  }
  let admission: ProfileStateRuntimeAdmission
  try {
    admission = acquireProfileStateRuntimeAdmission(sharedDir)
  } catch (error) {
    lock.release()
    return {
      ok: false,
      code: 'maintenance_active',
      exitCode: SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE,
      diagnostic: `[personal-shared] Profile-state access fenced: ${errorMessage(error)}`
    }
  }
  const releaseAll = (): void => {
    try {
      admission.release()
    } catch {}
    lock.release()
  }
  const activeProfileId = readActiveProfileId(sharedDir)
  const profileDb = join(sharedDir, 'profiles', activeProfileId, 'profile-state.db')
  const schemaError = checkSharedSchemas(sharedDir, profileDb, takeoverBots)
  if (schemaError) {
    releaseAll()
    return {
      ok: false,
      code: 'schema_incompatible',
      exitCode: 1,
      diagnostic: `[personal-shared] ${schemaError}`
    }
  }
  if (takeoverBots) {
    const inFlightErr = checkTakeoverInFlightWork(sharedDir, profileDb)
    if (inFlightErr) {
      releaseAll()
      return {
        ok: false,
        code: 'inflight_work_active',
        exitCode: 1,
        diagnostic: `[personal-takeover] ${inFlightErr}`
      }
    }
  }
  let backupPath: string | null = null
  const backupRoot = env[PERSONAL_SHARED_BACKUP_DIR_ENV]?.trim()
  if (backupRoot) {
    const rawMargin = Number(env[PERSONAL_SHARED_MIN_FREE_BYTES_ENV] ?? '')
    const marginBytes =
      Number.isFinite(rawMargin) && rawMargin >= 0 ? rawMargin : DEFAULT_BACKUP_MARGIN_BYTES
    const backup = backupSharedDataRoot({
      sharedDataDir: sharedDir,
      activeProfileId,
      backupRoot: resolve(backupRoot),
      marginBytes,
      includeTakeoverState: takeoverBots
    })
    if (!backup.ok) {
      releaseAll()
      return {
        ok: false,
        code: backup.code,
        exitCode: 1,
        diagnostic: `[personal-shared] ${backup.diagnostic}`
      }
    }
    backupPath = backup.backupPath
  }
  if (takeoverBots) {
    console.info(
      '[personal-takeover] External Telegram connector remains safely paused (official credentials are not copied).'
    )
  }
  process.once('exit', releaseAll)
  return { ok: true, lock, admission, sharedDataDir: sharedDir, backupPath, takeoverBots }
}
