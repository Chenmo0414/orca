import { parentPort, workerData } from 'node:worker_threads'
import { acquirePersonalSharedDataGuard } from './personal-shared-data-guard'

const port = parentPort
if (!port) {
  throw new Error('Personal profile guard requires a dedicated worker')
}
const args: { runtimeUserDataDir: string; sharedDataDir: string; version: string } = workerData
const guard = acquirePersonalSharedDataGuard({
  ...args,
  onExclusivityLost: () =>
    port.postMessage({
      ok: false,
      exitCode: 3,
      code: 'lock_held',
      diagnostic: 'Lost exclusive access to the shared profile'
    })
})
if (!guard.ok) {
  port.postMessage(guard)
  port.close()
} else {
  port.once('message', () => {
    try {
      guard.admission.release()
    } finally {
      guard.lock.release()
      port.close()
    }
  })
  port.postMessage({ ok: true, sharedDataDir: guard.sharedDataDir, backupPath: guard.backupPath })
}
