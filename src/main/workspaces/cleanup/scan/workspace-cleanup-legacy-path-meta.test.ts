import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostWorktreeTarget } from '#shared/worktree/host-qualified-identity'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import {
  cleanupTestFixtures,
  createWorkspace,
  DAY_MS,
  executeRemovalWithProbe,
  expectIntact,
  openStoreFromState,
  previewAndEvaluate,
  type TestWorkspace
} from './workspace-cleanup-legacy-path-meta.test-fixture'
import {
  legacyId,
  stateWithConflictingExactAndLegacy,
  stateWithConsistentDuplicate,
  stateWithOnlyLegacy
} from './workspace-cleanup-legacy-path-meta-state-fixture'

installRealWorkerThreadChildProcesses()
afterEach(cleanupTestFixtures)

function staleExactMeta(ws: TestWorkspace) {
  const meta = structuredClone(ws.meta)
  delete meta.taskFolderMembers
  delete meta.taskFolderId
  delete meta.taskFolderRoot
  meta.instanceId = `${ws.meta.instanceId}-stale`
  meta.displayName = 'stale exact'
  return meta
}

describe('workspace cleanup legacy Windows path metadata', () => {
  it('normal creation + restart keeps a multi-repo workspace with uncommitted companion work', async () => {
    const ws = await createWorkspace({ companion: 'uncommitted' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'normal-uncommitted')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toEqual(
      expect.arrayContaining(['dirty-files', 'ignored-files'])
    )
    expect(preview.workspace.input.git.atRiskLocalFiles?.samplePaths).toContain('api/.env')
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(execution.outcomes).toEqual([
      {
        outcome: 'kept',
        keepCause: 'uncommitted-changes',
        reason: expect.any(String),
        keptOnRecheck: true
      }
    ])
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'uncommitted.txt' })
  })

  it('normal creation + restart keeps a multi-repo workspace with unpushed and ignored companion work', async () => {
    const ws = await createWorkspace({ companion: 'unpushed' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'normal-unpushed')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toEqual(
      expect.arrayContaining(['unpushed-commits', 'ignored-files'])
    )
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(execution.outcomes).toEqual([
      {
        outcome: 'kept',
        keepCause: 'unpushed-commits',
        reason: expect.any(String),
        keptOnRecheck: true
      }
    ])
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'companion-unpushed.txt' })
  })

  it('legacy backslash meta key is resolved read-only for preview and fresh pre-removal recheck after clean -> dirty', async () => {
    const ws = await createWorkspace({ companion: 'clean' })
    const { state, legacyId: legacyKey } = stateWithOnlyLegacy(ws, 'backslash')
    const { store } = openStoreFromState(state, ws.tempRoot, 'legacy-backslash')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const cleanPreview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(cleanPreview.evaluation).toEqual({ action: 'delete', reason: expect.any(String) })
    if (!ws.companionPath) {
      throw new Error('missing companion')
    }
    await writeFile(join(ws.companionPath, '.env'), 'TOKEN=example\n')
    await writeFile(join(ws.companionPath, 'uncommitted.txt'), 'local companion edit\n')
    const dirtyPreview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    const execution = await executeRemovalWithProbe(ws, store, cleanPreview.workspace, now)
    expect(store.getWorktreeMeta(legacyKey)).toBeDefined()
    expect(store.getWorktreeMeta(ws.anchorId)).toBeUndefined()
    expect(dirtyPreview.evaluation).toMatchObject({ action: 'keep' })
    expect(dirtyPreview.workspace.input.blockers).toEqual(
      expect.arrayContaining(['dirty-files', 'ignored-files'])
    )
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'uncommitted-changes',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'uncommitted.txt' })
  })

  it('legacy mixed-separator meta key is resolved and keeps unpushed companion work', async () => {
    const ws = await createWorkspace({ companion: 'unpushed' })
    const { state, legacyId: legacyKey } = stateWithOnlyLegacy(ws, 'mixed')
    const { store } = openStoreFromState(state, ws.tempRoot, 'legacy-mixed')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(store.getWorktreeMeta(legacyKey)).toBeDefined()
    expect(store.getWorktreeMeta(ws.anchorId)).toBeUndefined()
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toEqual(
      expect.arrayContaining(['unpushed-commits', 'ignored-files'])
    )
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'unpushed-commits',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'companion-unpushed.txt' })
  })

  it('conflicting exact and legacy meta keys are kept with an explicit blocker', async () => {
    const ws = await createWorkspace({ companion: 'unpushed' })
    const { state } = stateWithConflictingExactAndLegacy(ws)
    const { store } = openStoreFromState(state, ws.tempRoot, 'conflict')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toContain('git-status-error')
    expect(preview.candidate?.blockers).toContain('git-status-error')
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'git-unknown',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'companion-unpushed.txt' })
  })

  it('consistent exact and legacy duplicates preserve normal companion protection without conflict', async () => {
    const ws = await createWorkspace({ companion: 'uncommitted' })
    const { state } = stateWithConsistentDuplicate(ws)
    const { store } = openStoreFromState(state, ws.tempRoot, 'consistent-duplicate')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toEqual(
      expect.arrayContaining(['dirty-files', 'ignored-files'])
    )
    expect(preview.workspace.input.blockers).not.toContain('git-status-error')
  })

  it('normal clean -> dirty re-check before removal keeps the workspace with zero removal calls', async () => {
    const ws = await createWorkspace({ companion: 'clean' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'normal-clean-dirty')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const cleanPreview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(cleanPreview.evaluation).toEqual({ action: 'delete', reason: expect.any(String) })
    if (!ws.companionPath) {
      throw new Error('missing companion')
    }
    await writeFile(join(ws.companionPath, '.env'), 'TOKEN=example\n')
    await writeFile(join(ws.companionPath, 'uncommitted.txt'), 'local companion edit\n')
    const execution = await executeRemovalWithProbe(ws, store, cleanPreview.workspace, now)
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'uncommitted-changes',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'uncommitted.txt' })
  })

  it('final beforePtyStop re-read keeps when conflicting legacy metadata appears after fresh recheck', async () => {
    const ws = await createWorkspace({ companion: 'clean' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'final-recheck-race')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toEqual({ action: 'delete', reason: expect.any(String) })
    const conflictId = legacyId(ws.anchorId, 'backslash')
    ws.probe.beforeRemove = () => {
      store.setWorktreeMeta(
        hostWorktreeTarget({ id: conflictId, hostId: LOCAL_EXECUTION_HOST_ID }),
        staleExactMeta(ws)
      )
    }
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'git-unknown',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws)
  })

  it('normal single-repo safety control remains removable through the intercepted sink', async () => {
    const ws = await createWorkspace({ multi: false })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'single-repo-control')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toEqual({ action: 'delete', reason: expect.any(String) })
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(execution.outcomes[0]).toEqual({ outcome: 'removed', reason: expect.any(String) })
    expect(execution).toMatchObject({ removeCalls: 1, archiveCalls: 0 })
    expect(existsSync(ws.sentinelWeb)).toBe(true)
  })

  it('malformed legacy TaskFolder metadata is kept conservatively', async () => {
    const ws = await createWorkspace({ companion: 'unpushed' })
    const { state, legacyId: legacyKey } = stateWithOnlyLegacy(ws, 'backslash')
    state.worktreeMeta[legacyKey]!.taskFolderMembers = []
    const { store } = openStoreFromState(state, ws.tempRoot, 'malformed-legacy')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toContain('git-status-error')
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'git-unknown',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: 'companion-unpushed.txt' })
  })

  it('legacy mixed-separator metadata keeps ignored-only companion files', async () => {
    const ws = await createWorkspace({ companion: 'ignored' })
    const { state } = stateWithOnlyLegacy(ws, 'mixed')
    const { store } = openStoreFromState(state, ws.tempRoot, 'legacy-ignored-only')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(preview.evaluation).toMatchObject({ action: 'keep' })
    expect(preview.workspace.input.blockers).toContain('ignored-files')
    expect(execution.outcomes[0]).toMatchObject({
      outcome: 'kept',
      keepCause: 'ignored-files',
      keptOnRecheck: true
    })
    expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
    expectIntact(ws, { companionFile: '.env' })
  })

  it('normal clean multi-repo safety object remains removable through the intercepted sink', async () => {
    const ws = await createWorkspace({ companion: 'clean' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'normal-multi-clean-control')
    const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
    const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
    expect(preview.evaluation).toEqual({ action: 'delete', reason: expect.any(String) })
    const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
    expect(execution.outcomes[0]).toEqual({ outcome: 'removed', reason: expect.any(String) })
    expect(execution).toMatchObject({ removeCalls: 1, archiveCalls: 0 })
    expect(existsSync(ws.sentinelWeb)).toBe(true)
    if (ws.sentinelApi) {
      expect(existsSync(ws.sentinelApi)).toBe(true)
    }
  })

  it('metadata query errors fail closed for preview and pre-removal recheck', async () => {
    const ws = await createWorkspace({ companion: 'unpushed' })
    const { store } = openStoreFromState(ws.state, ws.tempRoot, 'query-error')
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The test replaces the store lookup with a throwing probe and restores it after use.
    const target = store as unknown as {
      getWorktreeMetaForHost: typeof store.getWorktreeMetaForHost
    }
    const original = target.getWorktreeMetaForHost
    target.getWorktreeMetaForHost = () => {
      throw new Error('metadata query failed')
    }
    try {
      const now = Date.UTC(2099, 0, 1) + 3 * DAY_MS
      const preview = await previewAndEvaluate(store, ws.runtime, ws.anchorId, now)
      const execution = await executeRemovalWithProbe(ws, store, preview.workspace, now)
      expect(preview.evaluation).toMatchObject({ action: 'keep' })
      expect(preview.workspace.input.blockers).toContain('git-status-error')
      expect(execution.outcomes[0]).toMatchObject({
        outcome: 'kept',
        keepCause: 'git-unknown',
        keptOnRecheck: true
      })
      expect(execution).toMatchObject({ removeCalls: 0, archiveCalls: 0 })
      expectIntact(ws, { companionFile: 'companion-unpushed.txt' })
    } finally {
      target.getWorktreeMetaForHost = original
    }
  })
})
