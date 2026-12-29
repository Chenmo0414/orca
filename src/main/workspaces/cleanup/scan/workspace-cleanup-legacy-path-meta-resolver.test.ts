import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import { createCleanupWorktreeMetaResolver } from './workspace-cleanup-worktree-meta'
import {
  metaWithCompanions,
  resolverStoreFor,
  type ResolverMetaStore
} from './workspace-cleanup-legacy-path-meta-state-fixture'

function throwingStore(): ResolverMetaStore {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
  return {
    getAllWorktreeMeta: () => {
      throw new Error('metadata query failed')
    },
    getWorktreeMeta: () => undefined
  } as unknown as ResolverMetaStore
}

describe('cleanup metadata resolver scope and ambiguity rules', () => {
  const forwardId = 'web::C:/ws/alpha/web'
  const backslashId = 'web::C:\\ws\\alpha\\web'

  it('resolves separator-only legacy Windows drive metadata read-only', () => {
    const meta = metaWithCompanions()
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [backslashId]: meta })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: true, source: 'legacy', meta })
  })

  it('does not match the same path under another repo id', () => {
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ 'other::C:\\ws\\alpha\\web': metaWithCompanions() })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: true, source: 'none', meta: undefined })
  })

  it('does not match metadata owned by another host', () => {
    const remoteMeta: WorktreeMeta = { ...metaWithCompanions(), hostId: 'ssh:other-host' }
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [backslashId]: remoteMeta })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: true, source: 'none', meta: undefined })
  })

  it('does not apply Windows-separator fallback to WSL UNC or POSIX paths', () => {
    const wslForward = 'web::\\\\wsl.localhost\\Ubuntu\\home\\dev\\wt'
    const wslLegacy = 'web::\\\\wsl.localhost/Ubuntu/home/dev/wt'
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
    const wslStore = {
      getAllWorktreeMeta: () => ({ [wslLegacy]: metaWithCompanions() }),
      getWorktreeMeta: () => undefined
    } as unknown as ResolverMetaStore
    expect(
      createCleanupWorktreeMetaResolver(wslStore).resolve({
        worktreeId: wslForward,
        hostId: LOCAL_EXECUTION_HOST_ID
      })
    ).toMatchObject({ ok: true, source: 'none' })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
    const posixStore = {
      getAllWorktreeMeta: () => ({ '/home/dev/wt': metaWithCompanions() }),
      getWorktreeMeta: () => undefined
    } as unknown as ResolverMetaStore
    expect(
      createCleanupWorktreeMetaResolver(posixStore).resolve({
        worktreeId: '/home/dev/wt',
        hostId: LOCAL_EXECUTION_HOST_ID
      })
    ).toMatchObject({ ok: true, source: 'none' })
  })

  it('does not match folder-workspace instance ids', () => {
    const folderForward = 'web::C:/ws/alpha::workspace:00000000-0000-4000-8000-000000000000'
    const folderLegacy = 'web::C:\\ws\\alpha::workspace:00000000-0000-4000-8000-000000000000'
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [folderLegacy]: metaWithCompanions() })
    ).resolve({ worktreeId: folderForward, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: true, source: 'none' })
  })

  it('fails closed on conflicting exact and legacy rows', () => {
    const exact = metaWithCompanions('instance-exact')
    const legacy = metaWithCompanions('instance-legacy')
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [forwardId]: exact, [backslashId]: legacy })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: false, reason: 'conflict' })
  })

  it('fails closed on normalized near-matches beyond separator direction', () => {
    const doubleSlashLegacy = 'web::C:\\\\ws\\\\alpha\\web'
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [doubleSlashLegacy]: metaWithCompanions() })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: false, reason: 'conflict' })
  })

  it('fails closed when multiple distinct legacy keys normalize to the same checkout', () => {
    const mixedId = 'web::C:/ws\\alpha/web'
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({
        [backslashId]: metaWithCompanions('instance-one'),
        [mixedId]: metaWithCompanions('instance-two')
      })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: false, reason: 'conflict' })
  })

  it('fails closed when legacy TaskFolder metadata is incomplete', () => {
    const malformed: WorktreeMeta = { ...metaWithCompanions(), taskFolderMembers: [] }
    const resolution = createCleanupWorktreeMetaResolver(
      resolverStoreFor({ [backslashId]: malformed })
    ).resolve({ worktreeId: forwardId, hostId: LOCAL_EXECUTION_HOST_ID })
    expect(resolution).toMatchObject({ ok: false, reason: 'unverified' })
  })

  it('fails closed when the metadata store query throws', () => {
    const resolution = createCleanupWorktreeMetaResolver(throwingStore()).resolve({
      worktreeId: forwardId,
      hostId: LOCAL_EXECUTION_HOST_ID
    })
    expect(resolution).toMatchObject({ ok: false, reason: 'unverified' })
  })
})
