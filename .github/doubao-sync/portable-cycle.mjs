import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const read = async (p) => JSON.parse(await readFile(p, 'utf8'))
assert.equal(process.platform, 'win32')
const [previous, oldDigest, version, newDigest, inbox] = process.argv.slice(2)
const base = process.env.RUNNER_TEMP
assert.ok(base)
assert.equal(process.env.ORCA_BACKGROUND_LAUNCH, '1')
const root = await mkdtemp(join(base, 'orca-cycle-'))
async function unpack(label, expected, checksum) {
  assert.match(expected, /^\d+\.\d+\.\d+-personal\.\d+$/)
  assert.match(checksum, /^[0-9a-f]{64}$/)
  const archive = join(inbox, ['Orca-Personal-', expected, '-x64.zip'].join(''))
  const digest = createHash('sha256')
  for await (const data of createReadStream(archive)) {
    digest.update(data)
  }
  assert.equal(digest.digest('hex'), checksum)
  const dest = join(root, label)
  await mkdir(dest)
  execFileSync('tar.exe', ['-xf', archive, '-C', dest], { timeout: 180000, windowsHide: true })
  const info = await read(join(dest, 'version.json'))
  assert.equal(info.version, expected)
  if (process.env.GITHUB_ACTIONS === 'true') {
    assert.equal(
      info.commit,
      label === 'previous' ? process.env.ORCA_RELEASE_BASE_COMMIT : process.env.GITHUB_SHA
    )
  }
  assert.equal(info.dirty, false)
  assert.equal(info.branch, 'codex/doubao-windows')
  return dest
}
const prior = await unpack('previous', previous, oldDigest)
const next = await unpack('next', version, newDigest)
const shared = join(root, 'roaming', 'orca')
const backups = join(root, 'backups')
for (const dir of ['backups', 'local', 'roaming', 'home', 'scratch']) {
  await mkdir(join(root, dir))
}
await mkdir(shared)
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = server.address().port
server.close()
await once(server, 'close')
function rpc(meta, method, params = {}) {
  return new Promise((complete, reject) => {
    const pipe = meta.transports.find((t) => t.kind === 'named-pipe')
    const socket = createConnection(pipe.endpoint)
    socket.setTimeout(15000, () => socket.destroy(new Error('Runtime response timeout')))
    socket.once('error', reject)
    socket.on('connect', () =>
      socket.write(
        [
          JSON.stringify({ id: randomUUID(), authToken: meta.authToken, method, params }),
          '\n'
        ].join('')
      )
    )
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (!buf.includes('\n')) {
        return
      }
      socket.end()
      const reply = JSON.parse(buf.split('\n')[0])
      if (!reply.ok) {
        reject(new Error([method, reply.error?.code].join(' ')))
        return
      }
      complete(reply.result)
    })
  })
}
let reference
const envBase = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(ORCA_|ELECTRON_|GH_|GITHUB_|ACTIONS_|RUNNER_)/i.test(key)
  )
)
for (const [dir, expected, phase] of [
  [prior, previous, 'baseline'],
  [next, version, 'upgrade'],
  [prior, previous, 'rollback']
]) {
  const profile = join(root, phase)
  await mkdir(profile)
  const pkgPath = join(dir, 'resources/app/package.json')
  const pkg = await read(pkgPath)
  assert.equal(pkg.orcaPersonalVersion, expected)
  if (phase !== 'rollback') {
    const entry = pkg.main
    assert.equal(entry, './desktop-entry.mjs')
    const module =
      "import { app } from 'electron'\nimport { access } from 'node:fs/promises'\nawait import('./desktop-entry.mjs')\nconst t=setInterval(async()=>{try{await access(process.env.ORCA_QA_STOP)}catch{return}clearInterval(t);app.quit()},500)"
    await writeFile(join(dir, 'resources/app/qa.mjs'), module)
    pkg.main = './qa.mjs'
    await writeFile(pkgPath, JSON.stringify(pkg))
  }
  const signal = join(profile, 'close')
  await mkdir(join(profile, 'daemon-host'))
  const env = {
    ...envBase,
    TEMP: join(root, 'scratch'),
    TMP: join(root, 'scratch'),
    ORCA_PERSONAL_DAEMON_HOST_DIR: join(profile, 'daemon-host'),
    ORCA_CLI_COMMAND: join(dir, 'resources/bin/orca.exe'),
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_PERSONAL_EDITION: '1',
    ORCA_PERSONAL_VERSION: expected,
    ORCA_USER_DATA_PATH: profile,
    ORCA_DEV_USER_DATA_PATH: profile,
    ORCA_PERSONAL_SHARED_DATA_DIR: shared,
    ORCA_PERSONAL_SHARED_BACKUP_DIR: backups,
    ORCA_PERSONAL_SHARED_TAKEOVER_BOTS: '1',
    ORCA_RUNTIME_PORT: String(port),
    ORCA_QA_STOP: signal,
    APPDATA: join(root, 'roaming'),
    LOCALAPPDATA: join(root, 'local'),
    USERPROFILE: join(root, 'home'),
    HOME: join(root, 'home')
  }
  const child = spawn(join(dir, 'OrcaPersonal.exe'), [['--user-data-dir=', profile].join('')], {
    cwd: dir,
    env,
    stdio: 'ignore',
    windowsHide: true
  })
  const exited = once(child, 'exit')
  try {
    let meta
    for (let n = 0; n < 100 && !meta; n++) {
      assert.equal(child.exitCode, null, `${phase} exited before the runtime was ready`)
      await delay(600)
      try {
        const value = await read(join(profile, 'orca-runtime.json'))
        if (value.pid === child.pid) {
          meta = value
        }
      } catch {}
    }
    assert.ok(meta, 'No isolated runtime metadata')
    const status = await rpc(meta, 'status.get')
    assert.ok(status.runtimeId)
    const statusCli = JSON.parse(
      execFileSync(env.ORCA_CLI_COMMAND, ['status', '--json'], {
        cwd: dir,
        env,
        timeout: 30000,
        windowsHide: true,
        encoding: 'utf8'
      })
    ).result
    assert.equal(statusCli.app.pid, child.pid)
    assert.equal(statusCli.runtime.state, 'ready')
    const owner = await read(join(shared, 'orcad.lock'))
    assert.equal(owner.pid, child.pid)
    assert.equal(owner.version, ['personal-takeover:', expected].join(''))
    const identity = createHash('sha256')
      .update(await readFile(join(shared, 'host-installation.json')))
      .digest('hex')
    reference ??= identity
    assert.equal(identity, reference, 'Host identity changed')
    console.log(phase, expected, 'runtime, CLI and host identity verified')
  } finally {
    await writeFile(signal, 'close')
    const result = await Promise.race([exited, delay(30000, null, { ref: false })])
    assert.equal(result?.[0], 0, `${phase} failed to close normally`)
  }
}
