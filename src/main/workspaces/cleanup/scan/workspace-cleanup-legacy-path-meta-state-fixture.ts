import { randomUUID } from 'node:crypto'
import type { PersistedState } from '#shared/orca-profiles/persisted-state-types'
import type { TaskFolderMemberCheckout } from '#shared/project/task-folder/task-folder-types'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import { canonicalWorktreeIdentity } from '#shared/worktree/identity'
import type { TestWorkspace } from './workspace-cleanup-legacy-path-meta.test-fixture'
import type { CleanupMetaStore } from './workspace-cleanup-worktree-meta'

export type ResolverMetaStore = CleanupMetaStore

export function legacyId(forwardId: string, mode: 'backslash' | 'mixed'): string {
  const sep = forwardId.indexOf('::') + 2
  const path = forwardId.slice(sep)
  return `${forwardId.slice(0, sep)}${mode === 'backslash' ? path.replaceAll('/', '\\') : path.replace('/alpha/', '\\alpha/')}`
}

function addMeta(state: PersistedState, id: string, meta: WorktreeMeta): void {
  const instanceId = meta.instanceId ?? randomUUID()
  meta.instanceId = instanceId
  state.worktreeMeta[id] = meta
  state.worktreeMetaByIdentity = state.worktreeMetaByIdentity ?? {}
  state.worktreeIdentityAliases = state.worktreeIdentityAliases ?? {}
  const identityKey = canonicalWorktreeIdentity({
    worktreeId: id,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    instanceId
  })
  state.worktreeMetaByIdentity[identityKey] = meta
  state.worktreeIdentityAliases[`${LOCAL_EXECUTION_HOST_ID}|${id}`] = [identityKey]
}

function removeAnchorMeta(state: PersistedState, anchorId: string): void {
  for (const key of Object.keys(state.worktreeMeta)) {
    if (key.includes(anchorId)) {
      delete state.worktreeMeta[key]
    }
  }
  for (const key of Object.keys(state.worktreeMetaByIdentity ?? {})) {
    if (key.includes(anchorId)) {
      delete state.worktreeMetaByIdentity![key]
    }
  }
  for (const key of Object.keys(state.worktreeIdentityAliases ?? {})) {
    if (key.includes(anchorId)) {
      delete state.worktreeIdentityAliases![key]
    }
  }
}

export function stateWithOnlyLegacy(
  ws: TestWorkspace,
  mode: 'backslash' | 'mixed'
): { state: PersistedState; legacyId: string } {
  const state = structuredClone(ws.state)
  const meta = structuredClone(ws.meta)
  const id = legacyId(ws.anchorId, mode)
  removeAnchorMeta(state, ws.anchorId)
  addMeta(state, id, meta)
  return { state, legacyId: id }
}

function staleExactMeta(ws: TestWorkspace): WorktreeMeta {
  const meta = structuredClone(ws.meta)
  delete meta.taskFolderMembers
  delete meta.taskFolderId
  delete meta.taskFolderRoot
  meta.instanceId = randomUUID()
  meta.displayName = 'stale exact'
  return meta
}

export function stateWithConflictingExactAndLegacy(ws: TestWorkspace): {
  state: PersistedState
  legacyId: string
} {
  const state = structuredClone(ws.state)
  const id = legacyId(ws.anchorId, 'backslash')
  removeAnchorMeta(state, ws.anchorId)
  addMeta(state, ws.anchorId, staleExactMeta(ws))
  addMeta(state, id, structuredClone(ws.meta))
  return { state, legacyId: id }
}

export function stateWithConsistentDuplicate(ws: TestWorkspace): {
  state: PersistedState
  legacyId: string
} {
  const state = structuredClone(ws.state)
  const id = legacyId(ws.anchorId, 'backslash')
  addMeta(state, id, structuredClone(ws.meta))
  return { state, legacyId: id }
}

export function metaWithCompanions(instanceId = 'instance-1'): WorktreeMeta {
  const members: TaskFolderMemberCheckout[] = [
    {
      memberId: 'member-web',
      displayName: 'web',
      kind: 'git',
      repoId: 'web',
      sourcePath: 'C:\\repos\\web',
      checkoutPath: 'C:/ws/alpha/web',
      relativePath: 'web',
      branch: 'alpha'
    },
    {
      memberId: 'member-api',
      displayName: 'api',
      kind: 'git',
      repoId: 'api',
      sourcePath: 'C:\\repos\\api',
      checkoutPath: 'C:\\ws\\alpha\\api',
      relativePath: 'api',
      branch: 'alpha'
    }
  ]
  return {
    instanceId,
    hostId: LOCAL_EXECUTION_HOST_ID,
    taskFolderId: 'task-folder-1',
    taskFolderRoot: 'C:\\ws\\alpha',
    taskFolderMembers: members,
    displayName: 'alpha',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 1,
    createdAt: 1
  }
}

export function resolverStoreFor(metaById: Record<string, WorktreeMeta>): ResolverMetaStore {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
  return {
    getAllWorktreeMeta: () => metaById,
    getWorktreeMeta: (id: string) => metaById[id]
  } as unknown as ResolverMetaStore
}
