import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { CreateWorktreeArgs } from '#shared/worktree/create-types'
import type { PersistedState } from '#shared/orca-profiles/persisted-state-types'
import type { Repo } from '#shared/repository/repo-types'
import type { RuntimeWorktreePsSummary } from '#shared/worktree/catalog/runtime-worktree-contracts'
import type { GitWorktreeInfo } from '#shared/worktree/types'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import type { WorkspaceCleanupCandidate } from '#shared/workspace-cleanup/workspace-cleanup'
import type { WorkspaceCleanupEvaluation } from '#shared/workspace-cleanup/workspace-cleanup-evaluation'
import { evaluateWorkspaceCleanup } from '#shared/workspace-cleanup/workspace-cleanup-evaluation'
import { getDefaultWorkspaceCleanupRules } from '#shared/workspace-cleanup/workspace-cleanup-policy'
import { getDefaultPersistedState } from '#shared/orca-profiles/constants'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import { composeWorktreeId } from '#shared/worktree/id'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { Store } from '../../../persistence/loading-store/store'
import { ProfileStateSqliteAuthority } from '../../../persistence/profile-state/profile-state-sqlite-authority'
import { listWorktreesStrict } from '../../../git/worktrees/catalog/worktree-listing'
import { createLocalWorktree } from '../../creation/local/create-local-worktree'
import type { WorkspaceCleanupWorkspace } from '../workspace-cleanup-run-evidence'
import { collectWorkspaceCleanupWorkspaces } from '../workspace-cleanup-run-evidence'
import { removeWorkspacesForCleanup } from '../workspace-cleanup-removal-step'
import type { BotAutomationIndex } from './workspace-cleanup-bot-automation-index'
import { scanWorkspaceCleanup } from './workspace-cleanup-scan'

export const DAY_MS = 24 * 60 * 60 * 1000

export const cleanupRules = {
  ...getDefaultWorkspaceCleanupRules(),
  merged: { enabled: true },
  unchanged: { enabled: true, afterDays: 1 },
  inactive: { enabled: true, afterDays: 1, action: 'delete' as const },
  keepWhen: 'any-local-files' as const
}

const cleanupDirs: string[] = []
const closers: (() => Promise<void>)[] = []

export async function cleanupTestFixtures(): Promise<void> {
  for (const close of closers.splice(0).toReversed()) {
    await close().catch(() => undefined)
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function testGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Cleanup Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Cleanup Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid'
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_COMMON_DIR
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  return env
}

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: testGitEnv() }).trim()
}

async function initRepo(dir: string, sentinelDir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'maintenance.auto', 'false'])
  await writeFile(join(dir, '.gitignore'), '.env\n')
  await writeFile(join(dir, 'seed.txt'), 'seed\n')
  await mkdir(join(dir, sentinelDir), { recursive: true })
  await writeFile(join(dir, sentinelDir, 'keep.txt'), `${sentinelDir}-sentinel\n`)
  git(dir, ['add', '.gitignore', 'seed.txt', `${sentinelDir}/keep.txt`])
  git(dir, ['commit', '-m', 'init'])
  git(dir, ['update-ref', 'refs/remotes/origin/main', git(dir, ['rev-parse', 'HEAD'])])
}

function makeSummary(repo: Repo, wt: GitWorktreeInfo): RuntimeWorktreePsSummary {
  const branch = wt.branch || ''
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The summary fixture supplies all fields read by the cleanup scan.
  return {
    workspaceKind: 'git',
    worktreeId: composeWorktreeId(repo.id, wt.path),
    repoId: repo.id,
    hostId: LOCAL_EXECUTION_HOST_ID,
    repo: repo.path,
    path: wt.path,
    branch: branch.startsWith('refs/') ? branch : `refs/heads/${branch}`,
    isArchived: false,
    isMainWorktree: wt.isMainWorktree === true,
    hasHostSidebarActivity: false,
    parentWorktreeId: null,
    childWorktreeIds: [],
    displayName: branch.replace(/^refs\/heads\//, '') || 'wt',
    workspaceStatus: '',
    sortOrder: 0,
    lastActivityAt: 0,
    createdAt: 0,
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    linkedGitLabMR: null,
    linkedGitLabIssue: null,
    comment: '',
    isPinned: false,
    isActive: false,
    unread: false,
    liveTerminalCount: 0,
    hasAttachedPty: false,
    unverifiableTerminalCount: 0,
    lastOutputAt: null,
    preview: '',
    status: 'idle',
    agents: []
  } as unknown as RuntimeWorktreePsSummary
}

function readPersistedState(authority: ProfileStateSqliteAuthority): PersistedState {
  const raw = authority.readSerializedState()
  return JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw))
}

export function openStoreFromState(
  state: PersistedState,
  dir: string,
  label: string
): { store: Store; authority: ProfileStateSqliteAuthority } {
  const authority = new ProfileStateSqliteAuthority(
    join(dir, `legacy-meta-${label}.db`),
    'cleanup-legacy-meta-test'
  )
  authority.writeSerializedState(Buffer.from(JSON.stringify(state)))
  const store = new Store({
    dataFile: join(dir, `legacy-meta-${label}-orca-data.json`),
    profileStateAuthority: authority
  })
  closers.push(async () => {
    await store.freezeWritesAsync().catch(() => undefined)
    authority.close()
  })
  return { store, authority }
}

export type RuntimeProbe = {
  summaries: RuntimeWorktreePsSummary[]
  beforeRemove?: () => void | Promise<void>
  removeCalls: { selector: string }[]
  archiveCalls: { selector: string }[]
}

type RemoveOptions = { beforePtyStop?: () => Promise<void> | void }

function createRuntime(probe: RuntimeProbe): OrcaRuntimeService {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
  return {
    parts: {
      orchestration: {
        getExistingOrchestrationDb: () => null,
        listOrchestrationWorkerServers: async () => []
      },
      host: {
        getLocalProvider: () => ({ listProcesses: async () => [] }),
        readStoreInstallationId: async () => undefined
      },
      bots: { botItems: null },
      projects: { resolveLineageForWorktreeCreate: async () => undefined },
      catalog: {
        invalidateWorktreeCatalog: () => undefined,
        listRepos: () => []
      },
      events: {
        clientEvents: { on: () => () => {} },
        notifyWorktreesChangedForRemoteClients: () => undefined,
        notifyWorkspaceCleanupRunFinished: () => undefined
      },
      launches: {
        createTerminal: async () => {
          throw new Error('unexpected terminal launch')
        },
        getSetupTerminalTitle: () => 'setup'
      },
      workspaceCreation: { provisionManagedWorktreeTerminals: async () => ({}) },
      commands: {
        hostPRCache: null,
        listHostPRCacheWorktrees: async () => ({ worktrees: [], repos: [] })
      },
      queries: { listTerminals: async () => ({ truncated: false, terminals: [] }) },
      overview: {
        getWorktreePs: async (_limit?: unknown, _a?: unknown, _b?: unknown, scopedId?: string) => ({
          truncated: false,
          worktrees: scopedId
            ? probe.summaries.filter((row) => row.worktreeId === scopedId)
            : probe.summaries
        })
      },
      workspaces: {
        remoteFetches: {
          resolveRemoteTrackingBase: async () => undefined,
          getOrStartRemoteTrackingBaseRefresh: async () => ({ refreshed: false }),
          hasRemoteTrackingRef: async () => false
        },
        workspaceLifecycle: null,
        removeManagedWorktree: async (selector: string, opts?: RemoveOptions) => {
          await probe.beforeRemove?.()
          await opts?.beforePtyStop?.()
          probe.removeCalls.push({ selector })
          return {}
        },
        archiveManagedWorktree: async (selector: string, opts?: RemoveOptions) => {
          await probe.beforeRemove?.()
          await opts?.beforePtyStop?.()
          probe.archiveCalls.push({ selector })
          return { branch: true }
        }
      }
    }
  } as unknown as OrcaRuntimeService
}

export type TestWorkspace = {
  tempRoot: string
  webPath: string
  apiPath: string
  webRepo: Repo
  apiRepo: Repo
  anchorId: string
  anchorPath: string
  companionPath?: string
  sentinelWeb: string
  sentinelApi?: string
  metaKey: string
  meta: WorktreeMeta
  state: PersistedState
  probe: RuntimeProbe
  runtime: OrcaRuntimeService
}

type CompanionState = 'clean' | 'uncommitted' | 'unpushed' | 'ignored'

export async function createWorkspace(options: {
  multi?: boolean
  companion?: CompanionState
}): Promise<TestWorkspace> {
  const multi = options.multi !== false
  const tempRoot = await realpath(await mkdtemp(join(os.tmpdir(), 'orca-cleanup-legacy-meta-')))
  cleanupDirs.push(tempRoot)
  const webPath = join(tempRoot, 'repos', 'web')
  const apiPath = join(tempRoot, 'repos', 'api')
  await initRepo(webPath, 'sentinel-web')
  if (multi) {
    await initRepo(apiPath, 'sentinel-api')
  }
  const webRepo: Repo = {
    id: 'web',
    path: webPath,
    displayName: 'web',
    badgeColor: '#000000',
    addedAt: 0
  }
  const apiRepo: Repo = {
    id: 'api',
    path: apiPath,
    displayName: 'api',
    badgeColor: '#000000',
    addedAt: 0
  }
  const initialState = getDefaultPersistedState(tempRoot)
  initialState.repos = multi ? [webRepo, apiRepo] : [webRepo]
  initialState.settings = { ...initialState.settings, workspaceDir: join(tempRoot, 'workspaces') }
  const initialAuthority = new ProfileStateSqliteAuthority(
    join(tempRoot, 'initial.db'),
    'cleanup-legacy-meta-test'
  )
  initialAuthority.writeSerializedState(Buffer.from(JSON.stringify(initialState)))
  const initialStore = new Store({
    dataFile: join(tempRoot, 'initial-orca-data.json'),
    profileStateAuthority: initialAuthority
  })
  closers.push(async () => {
    await initialStore.freezeWritesAsync().catch(() => undefined)
    initialAuthority.close()
  })
  if (multi) {
    initialStore.updateProject('repo:web', {
      members: [
        { id: 'member-web', displayName: 'web', kind: 'git', repoId: 'web' },
        { id: 'member-api', displayName: 'api', kind: 'git', repoId: 'api' }
      ]
    })
  }
  const probe: RuntimeProbe = { summaries: [], removeCalls: [], archiveCalls: [] }
  const runtime = createRuntime(probe)
  const created = await createLocalWorktree(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
    {
      repoId: 'web',
      name: multi ? 'alpha' : 'solo',
      branchIntent: 'create-new'
    } as unknown as CreateWorktreeArgs,
    webRepo,
    initialStore,
    null,
    runtime
  )
  await initialStore.flushPendingOrThrowAsync()
  const state = readPersistedState(initialAuthority)
  const metaKey = Object.keys(state.worktreeMeta).find(
    (id) => state.worktreeMeta[id]?.taskFolderMembers || id === created.worktree.id
  )!
  const meta = structuredClone(state.worktreeMeta[metaKey]!)
  const anchorId = created.worktree.id
  const anchorPath = created.worktree.path
  const companionMember = meta.taskFolderMembers?.find(
    (member) => member.kind === 'git' && member.repoId === 'api'
  )
  const companionPath = companionMember?.checkoutPath
  const sentinelWeb = join(anchorPath, 'sentinel-web', 'keep.txt')
  const sentinelApi =
    multi && companionPath ? join(companionPath, 'sentinel-api', 'keep.txt') : undefined
  if (!existsSync(sentinelWeb) || (sentinelApi && !existsSync(sentinelApi))) {
    throw new Error('tracked sentinel files missing after workspace creation')
  }
  const instanceId = meta.instanceId
  for (const container of [state.worktreeMeta, state.worktreeMetaByIdentity ?? {}]) {
    for (const value of Object.values(container)) {
      if (value.instanceId === instanceId) {
        value.lastActivityAt = 0
        value.createdAt = 0
        value.orcaCreatedAt = 0
      }
    }
  }
  if (multi && companionPath) {
    if (options.companion === 'uncommitted') {
      await writeFile(join(companionPath, '.env'), 'TOKEN=example\n')
      await writeFile(join(companionPath, 'uncommitted.txt'), 'local companion edit\n')
    } else if (options.companion === 'unpushed') {
      await writeFile(join(companionPath, '.env'), 'TOKEN=example\n')
      await writeFile(join(companionPath, 'companion-unpushed.txt'), 'local companion work\n')
      git(companionPath, ['add', 'companion-unpushed.txt'])
      git(companionPath, ['commit', '-m', 'local companion work'])
    } else if (options.companion === 'ignored') {
      await writeFile(join(companionPath, '.env'), 'TOKEN=example\n')
    }
  }
  const webWorktrees = await listWorktreesStrict(webPath)
  const apiWorktrees = multi ? await listWorktreesStrict(apiPath) : []
  probe.summaries = [
    ...webWorktrees.map((wt) => makeSummary(webRepo, wt)),
    ...apiWorktrees.map((wt) => makeSummary(apiRepo, wt))
  ]
  return {
    tempRoot,
    webPath,
    apiPath,
    webRepo,
    apiRepo,
    anchorId,
    anchorPath,
    companionPath,
    sentinelWeb,
    sentinelApi,
    metaKey,
    meta,
    state,
    probe,
    runtime
  }
}

export async function previewAndEvaluate(
  store: Store,
  runtime: OrcaRuntimeService,
  anchorId: string,
  now: number
): Promise<{
  workspace: WorkspaceCleanupWorkspace
  candidate: WorkspaceCleanupCandidate | undefined
  evaluation: WorkspaceCleanupEvaluation
}> {
  const workspaces = await collectWorkspaceCleanupWorkspaces({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
    store: store as unknown as RuntimeStore,
    runtime,
    globalRules: cleanupRules,
    now,
    reviewNow: () => now
  })
  const workspace = workspaces.find((entry) => entry.ref.worktreeId === anchorId)
  if (!workspace) {
    throw new Error(`workspace missing: ${anchorId}`)
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
  const listed = await scanWorkspaceCleanup(store as unknown as RuntimeStore, {
    worktreeId: anchorId,
    includeAllWorkspaces: true
  })
  const candidate = listed.candidates.find((entry) => entry.worktreeId === anchorId)
  return {
    workspace,
    candidate,
    evaluation: evaluateWorkspaceCleanup(workspace.input, workspace.policy, now)
  }
}

export async function executeRemovalWithProbe(
  ws: TestWorkspace,
  store: Store,
  workspace: WorkspaceCleanupWorkspace,
  now: number
): Promise<{
  outcomes: Awaited<ReturnType<typeof removeWorkspacesForCleanup>>[number]['outcome'][]
  removeCalls: number
  archiveCalls: number
}> {
  const results = await removeWorkspacesForCleanup({
    runtime: ws.runtime,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
    store: store as unknown as RuntimeStore,
    globalRules: () => cleanupRules,
    removals: [{ workspace, ref: 'anchor', reason: 'unchanged' }],
    now: () => now,
    readAutomationIndex: () =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The isolated cleanup fixture supplies only the methods exercised by this scan.
      ({
        status: 'ok',
        recurringTargetWorktreeIds: new Set(),
        itemWrites: { value: 0 }
      }) as unknown as BotAutomationIndex,
    unattended: true
  })
  return {
    outcomes: results.map((row) => row.outcome),
    removeCalls: ws.probe.removeCalls.length,
    archiveCalls: ws.probe.archiveCalls.length
  }
}

export function expectIntact(ws: TestWorkspace, options: { companionFile?: string } = {}): void {
  expect(existsSync(ws.sentinelWeb), 'web sentinel removed').toBe(true)
  if (ws.sentinelApi) {
    expect(existsSync(ws.sentinelApi), 'api sentinel removed').toBe(true)
  }
  expect(git(ws.anchorPath, ['branch', '--show-current'])).toBe('alpha')
  if (ws.companionPath) {
    expect(git(ws.apiPath, ['branch', '--list', 'alpha'])).toContain('alpha')
    if (options.companionFile) {
      expect(existsSync(join(ws.companionPath, options.companionFile))).toBe(true)
    }
  }
}
