const { createHash } = require('node:crypto')
const { lstatSync, readFileSync, realpathSync } = require('node:fs')
const { join, win32 } = require('node:path')

function managedShortcut() {
  if (
    process.platform !== 'win32' ||
    !process.env.LOCALAPPDATA ||
    process.env.ORCA_PERSONAL_SHARED_DATA_DIR ||
    process.env.ORCA_USER_DATA_PATH ||
    process.env.ORCA_DEV_USER_DATA_PATH ||
    process.env.ELECTRON_RUN_AS_NODE === '1' ||
    process.argv.slice(1).some((arg) => arg !== '--updated')
  ) {
    return null
  }
  const root = join(process.env.LOCALAPPDATA, 'OrcaPersonal', 'desktop-binding')
  const digestFile = join(root, 'managed.sha256')
  if (!lstatSync(digestFile, { throwIfNoEntry: false })) {
    return null
  }
  const link = join(root, 'managed.lnk')
  for (const path of [digestFile, link]) {
    const stat = lstatSync(path)
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      !/^[A-Z]:\\/i.test(path) ||
      realpathSync.native(path).toLowerCase() !== win32.resolve(path).toLowerCase()
    ) {
      throw new Error('Invalid managed desktop registration')
    }
  }
  if (
    createHash('sha256').update(readFileSync(link)).digest('hex') !==
    readFileSync(digestFile, 'utf8').trim()
  ) {
    throw new Error('Managed shortcut changed')
  }
  return link
}

function openManagedDesktop(link) {
  const { app, shell } = require('electron')
  if (process.env.ORCA_BACKGROUND_LAUNCH === '1') {
    app.exit(0)
    return
  }
  app
    .whenReady()
    .then(async () => {
      const failure = await shell.openPath(link)
      if (failure) {
        throw new Error(failure)
      }
      app.exit(0)
    })
    .catch(fail)
}

function fail(error) {
  const { app, dialog } = require('electron')
  if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') {
    dialog.showErrorBox(
      'Orca Doubao',
      'Could not open your managed Orca desktop. Check the registered shortcut.'
    )
  }
  console.error(error)
  app.exit(1)
}

let managed
try {
  managed = managedShortcut()
} catch (error) {
  fail(error)
}
if (managed) {
  openManagedDesktop(managed)
} else if (managed === null) {
  require('./out/main/index.js')
}
