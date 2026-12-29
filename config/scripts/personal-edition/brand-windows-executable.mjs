import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'

const fromBuilder = createRequire(import.meta.resolve('electron-builder'))
const { getRceditBundle } = fromBuilder('app-builder-lib/out/toolsets/windows')
const iconPath = resolve(import.meta.dirname, '../../../resources/build/icon.ico')

export function verifyWindowsIcon(file) {
  const ico = readFileSync(iconPath)
  const exe = readFileSync(file)
  const count = ico.readUInt16LE(4)
  if (!count) {
    throw new Error('Empty application icon')
  }
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16
    const size = ico.readUInt32LE(entry + 8)
    const offset = ico.readUInt32LE(entry + 12)
    if (!size || offset + size > ico.length || !exe.includes(ico.subarray(offset, offset + size))) {
      throw new Error(`Missing Orca icon resource in ${basename(file)}`)
    }
  }
}

export async function brandWindowsExecutable(file, version) {
  const match = /^(\d+\.\d+\.\d+)-personal\.(\d+)$/.exec(version)
  const filename = basename(file)
  if (
    process.platform !== 'win32' ||
    !match ||
    !['OrcaDoubao.exe', 'OrcaPersonal.exe'].includes(filename)
  ) {
    throw new Error('Unexpected Windows executable or version')
  }
  const bundle = await getRceditBundle()
  const product = filename === 'OrcaDoubao.exe' ? 'Orca Doubao' : 'Orca Personal'
  const numeric = [match[1], match[2]].join('.')
  execFileSync(
    bundle.x64,
    [
      file,
      '--set-icon',
      iconPath,
      '--set-file-version',
      numeric,
      '--set-product-version',
      numeric,
      '--set-version-string',
      'ProductName',
      product,
      '--set-version-string',
      'FileDescription',
      product,
      '--set-version-string',
      'InternalName',
      filename,
      '--set-version-string',
      'OriginalFilename',
      filename
    ],
    { windowsHide: true, timeout: 90000 }
  )
  verifyWindowsIcon(file)
}
