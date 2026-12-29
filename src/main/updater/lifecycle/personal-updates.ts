import { app } from 'electron'
import { basename } from 'node:path'
import { isPersonalSharedMode } from '#shared/app-lifecycle/identity/personal-edition'
import { compareVersions } from '../releases/updater-fallback'
import type { createUpdaterCollaborators } from '../updater-collaborators'
import { handleElectronUpdaterProxyLogin } from './electron-updater-proxy-session'

type Services = ReturnType<typeof createUpdaterCollaborators>
const releases = 'https://github.com/Chenmo0414/orca/releases'
const personalVersion = /^\d+\.\d+\.\d+-personal\.\d+$/

export class PersonalUpdates {
  private checking = false

  private constructor(private readonly services: Services) {}

  static connect(services: Services): PersonalUpdates | undefined {
    if (
      process.platform !== 'win32' ||
      process.arch !== 'x64' ||
      basename(process.execPath).toLowerCase() !== 'orcadoubao.exe' ||
      !personalVersion.test(app.getVersion()) ||
      isPersonalSharedMode() ||
      services.settings.installMode !== 'interactive'
    ) {
      return
    }
    const update = new PersonalUpdates(services)
    const native = services.feed.autoUpdater()
    native.autoDownload = false
    native.autoInstallOnAppQuit = false
    native.allowPrerelease = true
    native.allowDowngrade = false
    native.setFeedURL({
      provider: 'generic',
      url: `${releases}/latest/download/`,
      channel: 'latest',
      useMultipleRangeRequest: false
    })
    native.on('login', handleElectronUpdaterProxyLogin)
    native.on('error', (error) => console.warn('[personal-updates]', error.message))
    native.on('download-progress', ({ percent }) => {
      const version = services.available.version
      if (version && services.available.isDownloadInFlight) {
        services.status.send({ state: 'downloading', version, percent })
      }
    })
    setTimeout(() => update.check(false), 20000).unref()
    let lastFocusCheck = Date.now()
    app.on('browser-window-focus', () => {
      if (Date.now() - lastFocusCheck >= 4 * 60 * 60 * 1000) {
        lastFocusCheck = Date.now()
        update.check(false)
      }
    })
    return update
  }

  dismiss(): void {
    const { status, available } = this.services
    if (status.current.state === 'available') {
      available.clear()
      status.send({ state: 'idle' })
    }
  }

  check(userInitiated: boolean): void {
    const { settings, status, available, handoff } = this.services
    if (
      this.checking ||
      handoff.isAdmitted ||
      available.isDownloadInFlight ||
      settings.isTeamUpdatesDisabled() ||
      (!userInitiated && !settings.areBackgroundChecksEnabled())
    ) {
      return
    }
    if (status.current.state === 'downloaded') {
      if (userInitiated) {
        status.send(status.current, { force: true })
      }
      return
    }
    this.checking = true
    available.clear()
    status.send({ state: 'checking', userInitiated })
    void this.findUpdate(userInitiated)
      .catch(() => {
        available.clear()
        status.send(
          userInitiated
            ? {
                state: 'error',
                userInitiated,
                message: 'Could not verify the Orca Doubao release on GitHub.'
              }
            : { state: 'idle' }
        )
      })
      .finally(() => {
        this.checking = false
      })
  }

  private async findUpdate(userInitiated: boolean): Promise<void> {
    const { feed, settings, status, available } = this.services
    const result = await feed.autoUpdater().checkForUpdates()
    if (!result) {
      throw new Error('Update check unavailable')
    }
    const { version, files } = result.updateInfo
    if (!personalVersion.test(version)) {
      throw new Error('Unexpected release channel')
    }
    settings.saveLastCheckAt()
    if (!result.isUpdateAvailable || compareVersions(version, app.getVersion()) <= 0) {
      status.send({ state: 'not-available', userInitiated })
      return
    }
    if (
      files.length !== 1 ||
      files[0].url !== `Orca-Doubao-${version}-x64.exe` ||
      !/^[A-Za-z0-9+/]{86}==$/.test(files[0].sha512) ||
      'packages' in result.updateInfo
    ) {
      throw new Error('Invalid Windows installer metadata')
    }
    const releaseUrl = `${releases}/tag/v${version}`
    available.offer(version)
    available.setReleaseUrl(releaseUrl)
    status.send({ state: 'available', version, releaseUrl, changelog: null })
    if (settings.isAutomaticDownloadAndInstallEnabled()) {
      this.download()
    }
  }

  download(): void {
    const { feed, available, status, settings } = this.services
    const version = available.version
    if (
      !version ||
      !available.isInstallable() ||
      available.isDownloadInFlight ||
      status.current.state !== 'available' ||
      settings.isTeamUpdatesDisabled()
    ) {
      return
    }
    available.beginDownload(version, false)
    status.send({ state: 'downloading', version, percent: 0 })
    void feed
      .autoUpdater()
      .downloadUpdate()
      .then((files) => {
        if (files.length !== 1 || version !== available.version) {
          throw new Error('Invalid download')
        }
        status.send({ state: 'downloaded', version, releaseUrl: `${releases}/tag/v${version}` })
      })
      .catch(() => {
        available.clear()
        status.send({
          state: 'error',
          failurePhase: 'download',
          version,
          userInitiated: true,
          message: 'Orca Doubao download failed. Check for updates again.'
        })
      })
      .finally(() => available.endDownload())
  }
}
