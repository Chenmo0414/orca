#!/usr/bin/env node
/**
 * Reproducible Windows portable candidate packager for Orca Personal.
 * Builds an isolated, unsigned, offline-runnable win-unpacked portable directory
 * under <install-root>/releases/<version> with version.json and SHA256SUMS.txt.
 *
 * Usage:
 *   node config/scripts/personal-edition/build-personal-portable.mjs --version 1.4.326-personal.1
 *   node config/scripts/personal-edition/build-personal-portable.mjs --version 1.4.326-personal.1 --skip-assets
 *   node config/scripts/personal-edition/build-personal-portable.mjs --version 1.4.326-personal.1 --mode lite-portable
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { brandWindowsExecutable } from './brand-windows-executable.mjs'

const require = createRequire(import.meta.url)

const { values } = parseArgs({
  options: {
    version: { type: 'string', default: '1.4.326-personal.1' },
    'install-root': { type: 'string', default: 'dist/personal' },
    'upstream-tag': { type: 'string', default: 'v1.4.326' },
    'doubao-base': { type: 'string', default: 'b4485553438b9ae22ab908151fcd4c0109206997' },
    mode: { type: 'string', default: 'lite-portable' },
    'skip-assets': { type: 'boolean', default: false },
    'skip-mobile-web': { type: 'boolean', default: false },
    overwrite: { type: 'boolean', default: false }
  }
})

const repoRoot = resolve(import.meta.dirname, '../../..')
const { assertMobileWebBundleBuilt } = require(
  join(
    repoRoot,
    'config',
    'scripts',
    'desktop-distribution',
    'runtime-verification',
    'verify-packaged-mobile-web-bundle.cjs'
  )
)
const installRoot = resolve(values['install-root'])
if (!/^\d+\.\d+\.\d+-personal\.\d+$/.test(values.version)) {
  throw new Error('Invalid personal release version')
}
const releasesDir = join(installRoot, 'releases')
const stageDir = join(installRoot, 'build-stage')
const targetDir = join(releasesDir, values.version)

function assertSafePath(candidate, label) {
  const norm = resolve(candidate)
    .toLowerCase()
    .replace(/[\\/]+$/, '')
  const forbidden = [
    process.env.APPDATA && join(process.env.APPDATA, 'orca'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'orca'),
    process.env.USERPROFILE && join(process.env.USERPROFILE, '.orca')
  ].filter(Boolean)
  for (const f of forbidden) {
    const fn = resolve(f)
      .toLowerCase()
      .replace(/[\\/]+$/, '')
    if (norm === fn || norm.startsWith(`${fn}\\`)) {
      throw new Error(`SAFETY ABORT: ${label} (${candidate}) overlaps protected path (${f})`)
    }
  }
}

assertSafePath(installRoot, 'install-root')
assertSafePath(targetDir, 'target-release')

if (existsSync(targetDir)) {
  if (!values.overwrite) {
    throw new Error(`Release already exists at ${targetDir}. Pass --overwrite to replace.`)
  }
  rmSync(targetDir, { recursive: true, force: true })
}

function run(cmd, args, extraEnv = {}) {
  console.log(`\n[build-personal] > ${cmd} ${args.join(' ')}`)
  const result = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32' && (cmd === 'pnpm' || cmd.endsWith('.cmd')),
    env: {
      ...process.env,
      ORCA_PERSONAL_EDITION: '1',
      ORCA_PERSONAL_VERSION: values.version,
      ...extraEnv
    }
  })
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${cmd} ${args.join(' ')}`)
  }
}

function gitOut(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

if (!values['skip-assets']) {
  run('pnpm', ['run', 'build:desktop:assets'])
}

mkdirSync(releasesDir, { recursive: true })

let mobileWebMeta = null
if (values.mode === 'electron-builder') {
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  run('pnpm', ['run', 'ensure:electron-runtime'])
  run('pnpm', [
    'exec',
    'electron-builder',
    '--config',
    'config/electron-builder.config.cjs',
    '--win',
    '--dir',
    `--config.directories.output=${stageDir}`
  ])
  const unpackedDir = join(stageDir, 'win-unpacked')
  if (!existsSync(unpackedDir)) {
    throw new Error(`Expected unpacked output at ${unpackedDir}`)
  }
  cpSync(unpackedDir, targetDir, { recursive: true })
  rmSync(stageDir, { recursive: true, force: true })
} else if (values.mode === 'lite-portable') {
  // Self-contained offline portable bundle using Electron runtime + out/ + runtime node_modules + ripgrep.
  run('pnpm', ['run', 'ensure:electron-runtime'])
  const electronDist = join(repoRoot, 'node_modules', 'electron', 'dist')
  if (!existsSync(join(electronDist, 'electron.exe'))) {
    throw new Error(`Missing Electron runtime at ${electronDist}`)
  }
  mkdirSync(targetDir, { recursive: true })
  cpSync(electronDist, targetDir, { recursive: true })
  const resDir = join(targetDir, 'resources')
  const appDir = join(resDir, 'app')
  mkdirSync(appDir, { recursive: true })
  cpSync(join(repoRoot, 'out'), join(appDir, 'out'), {
    recursive: true,
    filter: (file) => !file.endsWith('.map') && !file.endsWith('mobile-web-sourcemaps')
  })
  cpSync(join(repoRoot, 'resources'), join(appDir, 'resources'), { recursive: true })
  if (!values['skip-mobile-web']) {
    const srcMobileWeb = join(repoRoot, 'out', 'mobile-web')
    if (!existsSync(join(srcMobileWeb, 'manifest.json'))) {
      throw new Error(
        `Missing mobile-web bundle at ${srcMobileWeb}. Run 'pnpm run build:mobile-web' before packaging.`
      )
    }
    const dstMobileWeb = join(appDir, 'out', 'mobile-web')
    if (!existsSync(dstMobileWeb)) {
      cpSync(srcMobileWeb, dstMobileWeb, { recursive: true })
    }
    const manifest = assertMobileWebBundleBuilt(dstMobileWeb)
    const manifestSha256 = createHash('sha256')
      .update(readFileSync(join(dstMobileWeb, 'manifest.json')))
      .digest('hex')
    mobileWebMeta = {
      path: 'resources/app/out/mobile-web',
      schemaVersion: manifest.schemaVersion,
      buildId: manifest.buildId,
      manifestSha256,
      desktopVersion: manifest.desktopVersion,
      runtimeProtocolVersion: manifest.runtimeProtocolVersion,
      minCompatibleRuntimeProtocolVersion: manifest.minCompatibleRuntimeProtocolVersion,
      assetCount: manifest.assets.length,
      totalBytes: manifest.totalBytes
    }
  }
  for (const [srcRel, dstRel] of [
    ['resources/native-chat-visuals', 'native-chat-visuals'],
    ['resources/plugins/launch', 'plugins/launch'],
    ['resources/skills', 'skills'],
    ['resources/onboarding/feature-wall', 'onboarding/feature-wall'],
    [
      'src/shared/text/emojibase-en-shortcodes.json',
      'node_modules/emojibase-data/en/shortcodes/emojibase.json'
    ],
    ['node_modules/@vscode/ripgrep-universal/bin/win32-x64/rg.exe', 'ripgrep/win32-x64/rg.exe'],
    [
      'node_modules/@agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe',
      'agent-browser-win32-x64.exe'
    ]
  ]) {
    const src = join(repoRoot, srcRel)
    const dst = join(resDir, dstRel)
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: true })
    }
  }
  // Copy exact runtime node_modules closure matching packaged Orca.
  const { createPackagedRuntimeNodeModuleResources } = require(
    join(repoRoot, 'config', 'packaged-runtime-node-modules.cjs')
  )
  const runtimeResources = createPackagedRuntimeNodeModuleResources('win32')
  for (const entry of runtimeResources) {
    const dst = join(resDir, entry.to)
    if (existsSync(entry.from)) {
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(entry.from, dst, {
        recursive: true,
        dereference: true,
        filter: (srcPath) => {
          const base = srcPath.split(/[\\/]/).pop() ?? ''
          return base !== '.git' && !base.endsWith('.map')
        }
      })
    }
  }
  const appPkg = {
    name: 'orca-personal',
    productName: 'Orca Personal',
    version: values.version,
    main: './desktop-entry.mjs',
    orcaPersonalEdition: true,
    orcaPersonalVersion: values.version,
    orcaPersonalChannel: 'personal-local'
  }
  writeFileSync(join(appDir, 'package.json'), `${JSON.stringify(appPkg, null, 2)}\n`, 'utf8')
  cpSync(join(import.meta.dirname, 'desktop-entry.mjs'), join(appDir, 'desktop-entry.mjs'))
  const origExe = join(targetDir, 'electron.exe')
  const targetExe = join(targetDir, 'OrcaPersonal.exe')
  if (existsSync(origExe) && !existsSync(targetExe)) {
    cpSync(origExe, targetExe)
    rmSync(origExe, { force: true })
  }
  // Ship resources/bin/orca.exe so ORCA_CLI_COMMAND resolves to a working bundled launcher.
  if (process.platform === 'win32') {
    await brandWindowsExecutable(targetExe, values.version)
    run('node', ['config/scripts/native-build/windows/build-windows-cli-launcher.mjs'])
    const launcherSrc = join(repoRoot, 'native', 'windows-cli-launcher', '.build', 'orca.exe')
    if (!existsSync(launcherSrc)) {
      throw new Error(`Missing built Windows CLI launcher at ${launcherSrc}`)
    }
    const binDir = join(resDir, 'bin')
    mkdirSync(binDir, { recursive: true })
    cpSync(launcherSrc, join(binDir, 'orca.exe'))
    const adminRestartSrc = join(
      repoRoot,
      'native',
      'windows-cli-launcher',
      '.build',
      'orca-administrator-restart.exe'
    )
    if (existsSync(adminRestartSrc)) {
      cpSync(adminRestartSrc, join(binDir, 'orca-administrator-restart.exe'))
    }
  }
} else {
  throw new Error(`Unknown --mode: ${values.mode} (expected electron-builder or lite-portable)`)
}

const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
const commit = gitOut(['rev-parse', 'HEAD'])
const branch = gitOut(['rev-parse', '--abbrev-ref', 'HEAD'])
const dirty = gitOut(['status', '--porcelain']).length > 0

const versionMeta = {
  productName: 'Orca Personal',
  appId: 'com.chenmo0414.orca-personal',
  channel: 'personal-local',
  version: values.version,
  packageVersion: rootPkg.version,
  upstreamTag: values['upstream-tag'],
  doubaoBase: values['doubao-base'],
  branch,
  commit,
  dirty,
  mode: values.mode,
  builtAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  electronVersion: rootPkg.devDependencies?.electron ?? 'unknown',
  defaultWsPort: 6868,
  defaultCdpPort: 9522,
  mobileWebBundle: mobileWebMeta
}
writeFileSync(join(targetDir, 'version.json'), `${JSON.stringify(versionMeta, null, 2)}\n`, 'utf8')

// Generate SHA256SUMS.txt across release payload (deterministic sorted paths).
const files = []
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full)
    } else if (entry.isFile()) {
      const rel = relative(targetDir, full).replace(/\\/g, '/')
      if (rel !== 'SHA256SUMS.txt') {
        files.push({ rel, full })
      }
    }
  }
}
walk(targetDir)
files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))

const sumLines = []
for (const f of files) {
  const hash = createHash('sha256').update(readFileSync(f.full)).digest('hex')
  sumLines.push(`${hash}  ${f.rel}`)
}
writeFileSync(join(targetDir, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`, 'utf8')

const totalBytes = files.reduce((acc, f) => acc + statSync(f.full).size, 0)
console.log(
  `\n[build-personal] Packaged ${values.version} at ${targetDir} (${files.length} files, ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`
)
console.log(`[build-personal] Commit: ${commit} (dirty=${dirty})`)
