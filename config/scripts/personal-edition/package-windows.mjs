import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { build, Platform, Arch } from 'electron-builder'
import { brandWindowsExecutable } from './brand-windows-executable.mjs'

const [root, version] = process.argv.slice(2)
if (process.platform !== 'win32' || !/^\d+\.\d+\.\d+-personal\.\d+$/.test(version)) {
  throw new Error('Expected a Windows personal release')
}
const source = resolve(root, 'releases', version)
const meta = JSON.parse(readFileSync(join(source, 'version.json'), 'utf8'))
if (
  meta.version !== version ||
  !version.startsWith(`${meta.packageVersion}-personal.`) ||
  meta.upstreamTag !== `v${meta.packageVersion}` ||
  !meta.mobileWebBundle ||
  (process.env.GITHUB_ACTIONS === 'true' && (meta.dirty || meta.commit !== process.env.GITHUB_SHA))
) {
  throw new Error('Inconsistent build metadata')
}
for (const file of [
  'OrcaPersonal.exe',
  'resources/bin/orca.exe',
  'resources/app/out/main/index.js',
  'resources/app/out/cli/index.js'
]) {
  if (!existsSync(join(source, file))) {
    throw new Error(`Incomplete application: ${file}`)
  }
}
const output = resolve('dist/doubao')
if (existsSync(output) && readdirSync(output).length) {
  throw new Error('Expected an empty release directory')
}
mkdirSync(output, { recursive: true })
const zip = `Orca-Personal-${version}-x64.zip`
execFileSync('tar.exe', ['-a', '-cf', join(output, zip), '-C', source, '.'], {
  stdio: 'inherit',
  windowsHide: true
})

const standalone = resolve(root, 'standalone', version)
if (existsSync(standalone)) {
  throw new Error('Installer staging directory already exists')
}
cpSync(source, standalone, {
  recursive: true,
  filter: (file) => file !== join(source, 'SHA256SUMS.txt')
})
renameSync(join(standalone, 'OrcaPersonal.exe'), join(standalone, 'OrcaDoubao.exe'))
await brandWindowsExecutable(join(standalone, 'OrcaDoubao.exe'), version)
const resources = join(standalone, 'resources')
const pkg = join(resources, 'app', 'package.json')
const metadata = JSON.parse(readFileSync(pkg, 'utf8'))
metadata.version = version
metadata.name = 'orca-doubao'
metadata.productName = 'Orca Doubao'
metadata.main = './desktop-entry.mjs'
cpSync(join(import.meta.dirname, 'desktop-entry.mjs'), join(resources, 'app', 'desktop-entry.mjs'))
metadata.orcaPersonalChannel = 'doubao-windows'
writeFileSync(pkg, `${JSON.stringify(metadata, null, 2)}\n`)
writeFileSync(
  join(resources, 'app-update.yml'),
  [
    'provider: generic',
    'url: https://github.com/Chenmo0414/orca/releases/latest/download/',
    'channel: latest',
    'updaterCacheDirName: orca-doubao-updater',
    ''
  ].join('\n')
)
const file = `Orca-Doubao-${version}-x64.exe`
await build({
  targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
  prepackaged: standalone,
  publish: 'never',
  effectiveOptionComputed: ([defines]) => {
    if (
      defines.APP_FILENAME !== 'orca-doubao' ||
      defines.PRODUCT_FILENAME !== 'OrcaDoubao' ||
      defines.APP_ID !== 'com.chenmo0414.orca-doubao'
    ) {
      throw new Error('Refusing a Windows installer without an isolated application directory')
    }
    return false
  },
  config: {
    extends: null,
    appId: 'com.chenmo0414.orca-doubao',
    productName: 'Orca Doubao',
    extraMetadata: { name: 'orca-doubao', version },
    artifactName: file,
    directories: { output },
    win: { executableName: 'OrcaDoubao', icon: 'resources/build/icon.ico' },
    nsis: {
      installerIcon: 'resources/build/icon.ico',
      uninstallerIcon: 'resources/build/icon.ico',
      oneClick: true,
      perMachine: false,
      shortcutName: 'Orca Doubao',
      allowElevation: false,
      differentialPackage: true,
      deleteAppDataOnUninstall: false
    },
    publish: {
      provider: 'generic',
      url: 'https://github.com/Chenmo0414/orca/releases/latest/download/',
      channel: 'latest'
    }
  }
})
const installer = readFileSync(join(output, file))
if (installer.toString('ascii', 0, 2) !== 'MZ') {
  throw new Error('Invalid Windows installer')
}
const sha512 = createHash('sha512').update(installer).digest('base64')
writeFileSync(
  join(output, 'latest.yml'),
  [
    `version: ${version}`,
    'files:',
    `  - url: ${file}`,
    `    sha512: ${sha512}`,
    `    size: ${installer.length}`,
    `path: ${file}`,
    `sha512: ${sha512}`,
    `releaseDate: ${JSON.stringify(new Date().toISOString())}`,
    ''
  ].join('\n')
)
const checksums = [file, `${file}.blockmap`, zip, 'latest.yml'].map(
  (name) =>
    `${createHash('sha256')
      .update(readFileSync(join(output, name)))
      .digest('hex')}  ${name}`
)
writeFileSync(join(output, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`)
