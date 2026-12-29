import { app, dialog, shell } from 'electron'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, win32 } from 'node:path'
import { Worker } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const env = process.env
const key = Symbol.for('orca.personal.profile.owner')

async function optionalStat(path, read = stat) {
  try {
    return await read(path)
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return undefined
  }
}

async function managedShortcut() {
  if (
    process.platform !== 'win32' ||
    !env.LOCALAPPDATA ||
    env.ORCA_PERSONAL_SHARED_DATA_DIR ||
    env.ORCA_USER_DATA_PATH ||
    env.ORCA_DEV_USER_DATA_PATH ||
    env.ELECTRON_RUN_AS_NODE === '1' ||
    process.argv.slice(1).some((arg) => arg !== '--updated')
  ) {
    return null
  }
  const root = join(env.LOCALAPPDATA, 'OrcaPersonal', 'desktop-binding')
  const digestFile = join(root, 'managed.sha256')
  if (!(await optionalStat(digestFile, lstat))) {
    return null
  }
  const link = join(root, 'managed.lnk')
  for (const path of [digestFile, link]) {
    const info = await lstat(path)
    if (
      !info.isFile() ||
      info.size > 65536 ||
      !/^[A-Z]:\\/i.test(path) ||
      (await realpath(path)).toLowerCase() !== win32.resolve(path).toLowerCase()
    ) {
      throw new Error('Invalid managed desktop registration')
    }
  }
  if (
    createHash('sha256')
      .update(await readFile(link))
      .digest('hex') !== (await readFile(digestFile, 'utf8')).trim()
  ) {
    throw new Error('Managed shortcut changed')
  }
  return link
}

function startupFailure(code) {
  const chinese = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh')
  const messages = {
    invalid_shared_dir: [
      'Check the shared and runtime profile directories.',
      '请检查共享资料目录与运行目录，二者不能重叠。'
    ],
    maintenance_active: [
      'Finish profile maintenance before starting Orca.',
      '请等待资料维护完成后再启动 Orca。'
    ],
    lock_held: ['Another Orca process owns this profile.', '另一个 Orca 进程正在使用这份资料。'],
    schema_incompatible: [
      'This version cannot open the profile safely.',
      '当前版本无法安全打开这份资料。'
    ],
    inflight_work_active: [
      'Wait for active tasks and pending deliveries to finish.',
      '请等待运行中的任务和待确认投递完成。'
    ],
    insufficient_disk_space: [
      'Free up disk space for the profile backup.',
      '磁盘空间不足，请为资料备份腾出空间。'
    ],
    backup_failed: [
      'Orca could not back up the profile. Check storage permissions.',
      '资料备份失败，请检查存储位置和读写权限。'
    ]
  }
  return (
    messages[code]?.[chinese ? 1 : 0] ??
    (chinese ? 'Orca 启动失败，请查看日志。' : 'Orca could not start. Check the logs.')
  )
}

async function prepareProfile() {
  const shared = env.ORCA_PERSONAL_SHARED_DATA_DIR?.trim()
  const explicit = env.ORCA_USER_DATA_PATH?.trim() || env.ORCA_DEV_USER_DATA_PATH?.trim()
  const supplied = app.commandLine.getSwitchValue('user-data-dir')
  const portable = join(dirname(process.execPath), 'portable-data')
  const root = resolve(
    explicit ||
      supplied ||
      ((await optionalStat(portable))?.isDirectory()
        ? join(portable, 'user-data')
        : join(app.getPath('appData'), 'OrcaPersonal'))
  )
  if (supplied && win32.relative(root, resolve(supplied)) !== '') {
    throw new Error('Conflicting runtime profile locations')
  }
  if (!explicit && !supplied) {
    await mkdir(root, { recursive: true })
  }
  if (!supplied) {
    app.setPath('userData', root)
  }
  env.ORCA_USER_DATA_PATH = root
  if (!shared) {
    return
  }
  const manifest = require('./package.json')
  const version = env.ORCA_PERSONAL_VERSION?.trim() || manifest.orcaPersonalVersion
  const worker = new Worker(
    join(import.meta.dirname, 'out/main/personal-profile-worker-entry.js'),
    {
      workerData: { runtimeUserDataDir: root, sharedDataDir: resolve(shared), version }
    }
  )
  let ready = false
  let closing = false
  const exited = new Promise((done) => worker.once('exit', done))
  const close = async () => {
    if (!closing) {
      closing = true
      worker.postMessage('release')
    }
    await exited
  }
  await new Promise((accept, reject) => {
    const fail = (error) => {
      if (closing) {
        return
      }
      if (ready) {
        console.error(error)
        app.exit(3)
      } else {
        reject(error)
      }
    }
    worker.on('error', fail)
    worker.on('exit', (code) => fail(new Error(`Profile worker exited (${code})`)))
    worker.on('message', (result) => {
      if (!result.ok) {
        console.error(result.diagnostic)
        fail(Object.assign(new Error(startupFailure(result.code)), { exitCode: result.exitCode }))
        return
      }
      ready = true
      process[key] = { root, shared: result.sharedDataDir, close }
      accept()
    })
  })
}

try {
  const link = await managedShortcut()
  if (link) {
    if (env.ORCA_BACKGROUND_LAUNCH === '1') {
      app.exit(0)
    } else {
      app.whenReady().then(async () => {
        const failure = await shell.openPath(link)
        if (failure) {
          dialog.showErrorBox('Orca Doubao', failure)
        }
        app.exit(failure ? 1 : 0)
      })
    }
  } else {
    await prepareProfile()
    require('./out/main/index.js')
  }
} catch (error) {
  console.error(error)
  await process[key]?.close()
  if (env.ORCA_BACKGROUND_LAUNCH !== '1') {
    dialog.showErrorBox('Orca Doubao', error.message)
  }
  app.exit(error.exitCode || 1)
}
