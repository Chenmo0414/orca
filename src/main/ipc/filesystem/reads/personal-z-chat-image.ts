import { getAgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { win32 } from 'node:path'
import { PATH_OUTSIDE_ALLOWED_DIRECTORIES } from '#shared/file-access/local-file-access'
import { detectImageFileSignature } from '#shared/file-content/image-file-signature'
import { readRasterImageDimensions } from '#shared/file-preview/raster-image-dimensions'
import { lstatBigInt, realpathWithoutArchiveLock } from '../../../filesystem/asar-transparent-fs'
import { isWindowsUnusableEntryName } from '../../../filesystem/windows-entry-name'
import {
  openLocalRegularFile,
  readLocalFileBounded
} from '../../../filesystem/local-file-io/local-regular-file-read'
import type { LocalFileContent } from '../../../filesystem/local-file-io/filesystem-file-content-inspection'

const MAX_BYTES = 16 * 1024 * 1024
const MAX_PIXELS = 16 * 1024 * 1024

function denied(): never {
  throw new Error(PATH_OUTSIDE_ALLOWED_DIRECTORIES)
}

function safePart(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes(':') &&
    ![...name].some((char) => char.charCodeAt(0) < 32) &&
    !isWindowsUnusableEntryName(name)
  )
}

export function personalZImageTarget(input: string, root: string) {
  if (!/^[zZ]:[\\/]/.test(input) || !root.startsWith('\\\\')) {
    return null
  }
  const [server, share, ...folders] = root.slice(2).split('\\')
  const parts = input.slice(3).split(/[\\/]/)
  if (
    !server ||
    !share ||
    !folders.length ||
    ![server, share, ...folders, ...parts].every(safePart)
  ) {
    return null
  }
  if (parts.length <= folders.length || !folders.every((name, i) => name === parts[i])) {
    return null
  }
  const extension = win32.extname(input).slice(1).toLowerCase()
  if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) {
    return null
  }
  return {
    share: `\\\\${server}\\${share}`,
    parts,
    extension: extension === 'jpeg' ? 'jpg' : extension
  }
}

export function personalImageMime(bytes: Buffer, extension: string) {
  const sig = detectImageFileSignature(bytes)
  const size = readRasterImageDimensions(bytes)
  if (!sig || sig.extension !== extension || !size || size.width * size.height > MAX_PIXELS) {
    denied()
  }
  return sig.mimeType
}

export async function prepareChatImageRead(args: {
  filePath: string
  access?: { kind: string }
  connectionId?: string
  includeLocalLogMetadata?: boolean
  notebookLimit?: boolean
}): Promise<LocalFileContent | null> {
  if (args.access?.kind !== 'chat-image' || args.connectionId) {
    return null
  }
  const input = args.filePath
  // The attachment store can still be writing a tool image.
  await getAgentSessionAttachmentStore()?.whenWritten(input)
  if (args.includeLocalLogMetadata || args.notebookLimit) {
    return null
  }
  const root = process.env.ORCA_PERSONAL_Z_IMAGE_ROOT
  if (
    process.platform !== 'win32' ||
    process.env.ORCA_PERSONAL_EDITION !== '1' ||
    !root ||
    typeof input !== 'string'
  ) {
    return null
  }
  const target = personalZImageTarget(input, root)
  if (!target) {
    return null
  }
  // Pin the mapped share before touching any directory named by a chat.
  if ((await realpathWithoutArchiveLock('Z:\\')) !== target.share) {
    denied()
  }
  let path = target.share
  for (const name of target.parts) {
    path = win32.join(path, name)
    const st = await lstatBigInt(path)
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      denied()
    }
  }
  if ((await realpathWithoutArchiveLock(path)) !== path) {
    denied()
  }
  const before = await lstatBigInt(path)
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.ino === 0n ||
    before.size > BigInt(MAX_BYTES)
  ) {
    denied()
  }
  const { handle } = await openLocalRegularFile(path)
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1n ||
      opened.size !== before.size
    ) {
      denied()
    }
    const bytes = await readLocalFileBounded(handle, MAX_BYTES, Number(opened.size))
    const end = await lstatBigInt(path)
    if (
      !end.isFile() ||
      end.dev !== opened.dev ||
      end.ino !== opened.ino ||
      end.size !== BigInt(bytes.length) ||
      end.nlink !== 1n ||
      end.mtimeNs !== opened.mtimeNs ||
      (await realpathWithoutArchiveLock(path)) !== path
    ) {
      denied()
    }
    const mimeType = personalImageMime(bytes, target.extension)
    return { content: bytes.toString('base64'), isBinary: true, isImage: true, mimeType }
  } finally {
    await handle.close()
  }
}
