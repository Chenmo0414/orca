import { isDeepStrictEqual } from 'node:util'
import { normalizeRuntimePathForComparison } from '#shared/file-access/cross-platform-path'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId,
  type ExecutionHostId
} from '#shared/execution-host/execution-host'
import { windowsDriveSeparatorKey } from '#shared/terminal/pty/lifecycle/pty-session-id-format'
import {
  composeWorktreeId,
  FOLDER_WORKSPACE_INSTANCE_SEPARATOR,
  splitWorktreeId
} from '#shared/worktree/id'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import { readAllWorktreeMetaForHost } from '../../../persistence/host-qualified-worktree-meta'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/

export type CleanupMetaStore = Pick<RuntimeStore, 'getAllWorktreeMeta'> &
  Partial<
    Pick<
      RuntimeStore,
      | 'getAllWorktreeMetaForHost'
      | 'getWorktreeMeta'
      | 'getWorktreeMetaForHost'
      | 'peekWorktreeMetaForHost'
    >
  >

type LegacyMetaEntry = { id: string; meta: WorktreeMeta }

export type CleanupWorktreeMetaResolution =
  | { ok: true; meta: WorktreeMeta | undefined; source: 'exact' | 'legacy' | 'none' }
  | { ok: false; reason: 'conflict' | 'unverified'; legacyIds: readonly string[] }

type LegacyMetaIndex =
  | {
      ok: true
      bySeparator: Map<string, LegacyMetaEntry[]>
      byNormalized: Map<string, LegacyMetaEntry[]>
    }
  | { ok: false }

export type CleanupWorktreeMetaResolver = {
  resolve: (args: {
    worktreeId: string
    hostId?: ExecutionHostId
    exactLookup?: () => WorktreeMeta | undefined
    /** Read-only bot/ownership lookups skip conflict scanning when an exact row exists. */
    checkConflicts?: boolean
  }) => CleanupWorktreeMetaResolution
}

function pushToMap(map: Map<string, LegacyMetaEntry[]>, key: string, entry: LegacyMetaEntry): void {
  const existing = map.get(key)
  if (existing) {
    existing.push(entry)
  } else {
    map.set(key, [entry])
  }
}

function isLocalWindowsDriveId(worktreeId: string): boolean {
  if (worktreeId.includes(FOLDER_WORKSPACE_INSTANCE_SEPARATOR)) {
    return false
  }
  const parsed = splitWorktreeId(worktreeId)
  return Boolean(
    parsed?.repoId && parsed.worktreePath && WINDOWS_DRIVE_PATH.test(parsed.worktreePath)
  )
}

function normalizedWorktreeKey(worktreeId: string): string | null {
  const parsed = splitWorktreeId(worktreeId)
  if (!parsed?.repoId || !parsed.worktreePath || !WINDOWS_DRIVE_PATH.test(parsed.worktreePath)) {
    return null
  }
  return composeWorktreeId(parsed.repoId, normalizeRuntimePathForComparison(parsed.worktreePath))
}

/** Reject incomplete/ambiguous TaskFolder metadata before it can be used to decide a removal. */
function hasReliableTaskFolderMeta(meta: WorktreeMeta | undefined): boolean {
  if (!meta) {
    return true
  }
  const hasTaskFolder =
    meta.taskFolderId !== undefined ||
    meta.taskFolderRoot !== undefined ||
    meta.taskFolderMembers !== undefined
  if (!hasTaskFolder) {
    return true
  }
  if (!Array.isArray(meta.taskFolderMembers) || meta.taskFolderMembers.length === 0) {
    return false
  }
  const seenRelativePaths = new Set<string>()
  for (const member of meta.taskFolderMembers) {
    if (
      !member ||
      typeof member !== 'object' ||
      (member.kind !== 'git' && member.kind !== 'folder') ||
      typeof member.checkoutPath !== 'string' ||
      !member.checkoutPath.trim() ||
      typeof member.relativePath !== 'string' ||
      !member.relativePath.trim() ||
      seenRelativePaths.has(member.relativePath)
    ) {
      return false
    }
    seenRelativePaths.add(member.relativePath)
  }
  return true
}

function readDefaultExactMeta(
  store: CleanupMetaStore,
  worktreeId: string,
  hostId: ExecutionHostId
): WorktreeMeta | undefined {
  const hostMeta =
    typeof store.peekWorktreeMetaForHost === 'function'
      ? store.peekWorktreeMetaForHost(worktreeId, hostId)
      : typeof store.getWorktreeMetaForHost === 'function'
        ? store.getWorktreeMetaForHost(worktreeId, hostId)
        : undefined
  if (hostMeta) {
    return hostMeta
  }
  if (normalizeExecutionHostId(hostId) !== LOCAL_EXECUTION_HOST_ID) {
    return undefined
  }
  const raw =
    typeof store.getWorktreeMeta === 'function' ? store.getWorktreeMeta(worktreeId) : undefined
  return raw && (!raw.hostId || normalizeExecutionHostId(raw.hostId) === LOCAL_EXECUTION_HOST_ID)
    ? raw
    : undefined
}

export function createCleanupWorktreeMetaResolver(
  store: CleanupMetaStore
): CleanupWorktreeMetaResolver {
  let cachedIndex: LegacyMetaIndex | undefined
  const legacyIndex = (): LegacyMetaIndex => {
    if (cachedIndex) {
      return cachedIndex
    }
    if (
      typeof store.getAllWorktreeMeta !== 'function' &&
      typeof store.getAllWorktreeMetaForHost !== 'function'
    ) {
      cachedIndex = { ok: true, bySeparator: new Map(), byNormalized: new Map() }
      return cachedIndex
    }
    try {
      const allMeta = readAllWorktreeMetaForHost(store, LOCAL_EXECUTION_HOST_ID)
      const bySeparator = new Map<string, LegacyMetaEntry[]>()
      const byNormalized = new Map<string, LegacyMetaEntry[]>()
      for (const [id, meta] of Object.entries(allMeta)) {
        if (
          !meta ||
          (meta.hostId && normalizeExecutionHostId(meta.hostId) !== LOCAL_EXECUTION_HOST_ID) ||
          !isLocalWindowsDriveId(id)
        ) {
          continue
        }
        const normalizedKey = normalizedWorktreeKey(id)
        if (!normalizedKey) {
          continue
        }
        const entry = { id, meta }
        pushToMap(bySeparator, windowsDriveSeparatorKey(id), entry)
        pushToMap(byNormalized, normalizedKey, entry)
      }
      cachedIndex = { ok: true, bySeparator, byNormalized }
      return cachedIndex
    } catch {
      cachedIndex = { ok: false }
      return cachedIndex
    }
  }

  return {
    resolve: ({ worktreeId, hostId, exactLookup, checkConflicts = true }) => {
      const effectiveHost = hostId ?? LOCAL_EXECUTION_HOST_ID
      const exact = () =>
        exactLookup ? exactLookup() : readDefaultExactMeta(store, worktreeId, effectiveHost)
      const localWindows =
        process.platform === 'win32' &&
        normalizeExecutionHostId(effectiveHost) === LOCAL_EXECUTION_HOST_ID &&
        isLocalWindowsDriveId(worktreeId)
      if (!localWindows) {
        const meta = exact()
        return { ok: true, meta, source: meta ? 'exact' : 'none' }
      }
      let exactMeta: WorktreeMeta | undefined
      try {
        exactMeta = exact()
      } catch {
        return { ok: false, reason: 'unverified', legacyIds: [] }
      }
      if (!hasReliableTaskFolderMeta(exactMeta)) {
        return { ok: false, reason: 'unverified', legacyIds: [] }
      }
      if (exactMeta && !checkConflicts) {
        return { ok: true, meta: exactMeta, source: 'exact' }
      }
      const index = legacyIndex()
      if (!index.ok) {
        return { ok: false, reason: 'unverified', legacyIds: [] }
      }
      const requestedSeparatorKey = windowsDriveSeparatorKey(worktreeId)
      const requestedNormalizedKey = normalizedWorktreeKey(worktreeId)
      const separatorOthers =
        index.bySeparator.get(requestedSeparatorKey)?.filter((entry) => entry.id !== worktreeId) ??
        []
      const nearOthers = requestedNormalizedKey
        ? (index.byNormalized
            .get(requestedNormalizedKey)
            ?.filter(
              (entry) =>
                entry.id !== worktreeId &&
                windowsDriveSeparatorKey(entry.id) !== requestedSeparatorKey
            ) ?? [])
        : []
      const legacyIds = [...new Set([...separatorOthers, ...nearOthers].map((entry) => entry.id))]
      if (nearOthers.length > 0) {
        return { ok: false, reason: 'conflict', legacyIds }
      }
      if (exactMeta) {
        if (separatorOthers.length === 0) {
          return { ok: true, meta: exactMeta, source: 'exact' }
        }
        if (separatorOthers.every((entry) => isDeepStrictEqual(entry.meta, exactMeta))) {
          return { ok: true, meta: exactMeta, source: 'exact' }
        }
        return { ok: false, reason: 'conflict', legacyIds }
      }
      if (separatorOthers.length === 0) {
        return { ok: true, meta: undefined, source: 'none' }
      }
      if (separatorOthers.length > 1) {
        return { ok: false, reason: 'conflict', legacyIds }
      }
      const legacyMeta = separatorOthers[0]!.meta
      if (!hasReliableTaskFolderMeta(legacyMeta)) {
        return { ok: false, reason: 'unverified', legacyIds }
      }
      return { ok: true, meta: legacyMeta, source: 'legacy' }
    }
  }
}

/** Read-only host-scoped metadata for cleanup helpers; unverifiable or conflicting rows fail closed. */
export function readCleanupWorktreeMetaForHost(
  store: RuntimeStore,
  worktreeId: string,
  hostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
): WorktreeMeta | undefined {
  try {
    const resolution = createCleanupWorktreeMetaResolver(store).resolve({
      worktreeId,
      hostId,
      checkConflicts: false
    })
    return resolution.ok ? resolution.meta : undefined
  } catch {
    return undefined
  }
}
