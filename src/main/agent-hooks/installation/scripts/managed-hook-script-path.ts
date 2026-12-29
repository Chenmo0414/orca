import { homedir } from 'node:os'
import { join } from 'node:path'
import { isPersonalEdition } from '#shared/app-lifecycle/identity/personal-edition'
import { orcaUserDir } from '../../../credentials/orca-user-directory'

export const MANAGED_HOOK_SCRIPTS_DIR_NAME = 'agent-hooks'

// Parallel Orca instances must share one user-wide script path, except isolated personal builds.
export function getSharedManagedScriptPath(scriptFileName: string): string {
  if (isPersonalEdition()) {
    const base = process.env.ORCA_USER_DATA_PATH?.trim() || join(homedir(), '.orca-personal')
    return join(base, 'agent-hooks-scripts', scriptFileName)
  }
  return join(orcaUserDir(), MANAGED_HOOK_SCRIPTS_DIR_NAME, scriptFileName)
}
