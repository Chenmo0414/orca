import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  getPersonalEditionVersion,
  isPersonalSharedTakeoverMode
} from '#shared/app-lifecycle/identity/personal-edition'
import type { InstallReadiness, QuitAndInstallAdmission } from '#shared/updater/update-status-types'
import type { createUpdaterCollaborators } from '../updater-collaborators'
import { compareVersions } from '../releases/updater-fallback'
import { hasAutomaticInstallBlockingWork } from './automatic-install-blocking-work'

type Services = ReturnType<typeof createUpdaterCollaborators>
type Action = 'download' | 'restart'
const releases = 'https://github.com/Chenmo0414/orca/releases'
const channel = /^\d+\.\d+\.\d+-personal\.[1-9]\d*$/

export class ManagedUpdates {
  private busy = false
  private version: string | undefined

  private constructor(
    private readonly services: Services,
    private readonly current: string,
    private readonly mailbox: string
  ) {}

  static connect(services: Services): ManagedUpdates | undefined {
    const current = getPersonalEditionVersion()
    const root = process.env.ORCA_USER_DATA_PATH
    if (
      process.platform !== 'win32' ||
      process.env.ORCA_MANAGED_UPDATES !== '1' ||
      !isPersonalSharedTakeoverMode() ||
      !current ||
      !channel.test(current) ||
      !root ||
      services.settings.installMode !== 'interactive'
    ) {
      return
    }
    const bridge = new ManagedUpdates(services, current, join(root, 'managed-updates'))
    setTimeout(() => bridge.check(false), 60000).unref()
    let last = Date.now()
    app.on('browser-window-focus', () => {
      if (Date.now() - last >= 4 * 3600000) {
        last = Date.now()
        bridge.check(false)
      }
    })
    return bridge
  }

  dismiss(): void {
    if (!this.busy && this.services.status.current.state === 'available') {
      this.version = undefined
      this.services.status.send({ state: 'idle' })
    }
  }

  check(manual: boolean): void {
    const { status, settings } = this.services
    if (
      this.busy ||
      settings.isTeamUpdatesDisabled() ||
      (!manual && !settings.areBackgroundChecksEnabled())
    ) {
      return
    }
    if (status.current.state === 'downloaded') {
      status.send(status.current, { force: true })
      return
    }
    this.busy = true
    status.send({ state: 'checking', userInitiated: manual })
    void this.fetchLatest()
      .then((version) => {
        this.busy = false
        settings.saveLastCheckAt()
        if (compareVersions(version, this.current) <= 0) {
          status.send({ state: 'not-available', userInitiated: manual })
          return
        }
        this.version = version
        status.send({
          state: 'available',
          version,
          releaseUrl: `${releases}/tag/v${version}`,
          changelog: null
        })
        if (settings.isAutomaticDownloadAndInstallEnabled()) {
          this.download()
        }
      })
      .catch(() => {
        this.busy = false
        status.send(
          manual
            ? {
                state: 'error',
                userInitiated: true,
                message: 'Could not verify the managed release on GitHub.'
              }
            : { state: 'idle' }
        )
      })
  }

  private async fetchLatest(): Promise<string> {
    const response = await fetch('https://api.github.com/repos/Chenmo0414/orca/releases/latest', {
      signal: AbortSignal.timeout(25000)
    })
    if (!response.ok) {
      throw new Error('Missing release')
    }
    const info: {
      tag_name?: string
      draft?: boolean
      prerelease?: boolean
      assets?: { name: string; digest: string }[]
    } = await response.json()
    const version = info.tag_name?.slice(1)
    if (
      !version ||
      !channel.test(version) ||
      info.tag_name !== `v${version}` ||
      info.draft !== false ||
      info.prerelease !== false ||
      !info.assets?.some(
        (file) =>
          file.name === `Orca-Personal-${version}-x64.zip` &&
          /^sha256:[a-f0-9]{64}$/.test(file.digest)
      )
    ) {
      throw new Error('Unexpected update channel')
    }
    return version
  }

  private async request(action: Action, version: string): Promise<void> {
    const id = randomUUID()
    await mkdir(this.mailbox, { recursive: true })
    const pending = join(this.mailbox, `${id}.tmp`)
    const reply = join(this.mailbox, `${id}.reply`)
    const request = join(this.mailbox, `${id}.request`)
    const deadline = Date.now() + (action === 'download' ? 2100000 : 90000)
    await writeFile(
      pending,
      JSON.stringify({ id, version, current: this.current, pid: process.pid, action, deadline }),
      { flag: 'wx' }
    )
    await rename(pending, request)
    try {
      while (Date.now() < deadline) {
        const data = await readFile(reply, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            throw error
          }
          return null
        })
        if (data) {
          const receipt: { id?: string; version?: string; ok?: boolean; action?: string } =
            JSON.parse(data)
          if (
            receipt.id !== id ||
            receipt.version !== version ||
            receipt.action !== action ||
            receipt.ok !== true
          ) {
            throw new Error('Not ready')
          }
          return
        }
        await sleep(1000)
      }
      throw new Error('Supervisor did not respond')
    } finally {
      await Promise.all(
        [reply, request].map((path) => rm(path, { force: true }).catch(() => undefined))
      )
    }
  }

  download(): void {
    const version = this.version
    const { status, settings } = this.services
    if (
      !version ||
      this.busy ||
      status.current.state !== 'available' ||
      settings.isTeamUpdatesDisabled()
    ) {
      return
    }
    this.busy = true
    status.send({ state: 'downloading', percent: 0, version })
    void this.request('download', version)
      .then(() => {
        status.send({ state: 'downloaded', version, releaseUrl: `${releases}/tag/v${version}` })
      })
      .catch(() => {
        status.send({
          state: 'error',
          version,
          failurePhase: 'download',
          message: 'Managed update could not be verified. Check the supervisor log.',
          userInitiated: true
        })
      })
      .finally(() => {
        this.busy = false
      })
  }

  readiness(expected?: string): InstallReadiness {
    if (this.busy || hasAutomaticInstallBlockingWork()) {
      return { ok: false, reason: 'busy' }
    }
    if (this.services.settings.isTeamUpdatesDisabled()) {
      return { ok: false, reason: 'team-policy' }
    }
    if (
      !this.version ||
      this.services.status.current.state !== 'downloaded' ||
      (expected && this.version !== expected)
    ) {
      return { ok: false, reason: 'version-mismatch' }
    }
    return { ok: true }
  }

  restart(): QuitAndInstallAdmission {
    const version = this.version
    const ready = this.readiness()
    if (!ready.ok || !version) {
      return { accepted: false, reason: 'busy' }
    }
    this.busy = true
    const { status } = this.services
    status.send({ state: 'downloaded', version, installing: true })
    void this.request('restart', version)
      .then(() => {
        if (hasAutomaticInstallBlockingWork()) {
          throw new Error('New activity')
        }
        this.busy = false
        app.quit()
      })
      .catch(() => {
        this.busy = false
        status.notifyWindow('updater:quitAndInstallAborted')
        status.send({ state: 'downloaded', version, automaticInstallHeld: true }, { force: true })
      })
    return { accepted: true, deferred: true }
  }
}
