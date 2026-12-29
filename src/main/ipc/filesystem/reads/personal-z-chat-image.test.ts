import { expect, it } from 'vitest'
import {
  personalZImageTarget,
  personalImageMime,
  prepareChatImageRead
} from './personal-z-chat-image'

it.runIf(process.platform === 'win32')(
  'only allows raster paths below the configured Z work folder',
  () => {
    const root = '\\\\host\\share\\work\\review'
    expect(personalZImageTarget('Z:/work/review/sub/图.png', root)).toEqual({
      share: '\\\\host\\share',
      parts: ['work', 'review', 'sub', '图.png'],
      extension: 'png'
    })
    for (const name of [
      'Z:/work/review2/a.png',
      'Z:/work/review/../a.png',
      'Z:/work/review/NUL.png',
      'Z:/work/review/a:b.png',
      'Z:/work/review/folder. /a.png',
      'Z:/work/review/a.svg',
      'Z:/work/review/a.txt',
      'X:/work/review/a.png',
      'Z:work/review/a.png',
      '\\\\host\\share\\work\\review\\a.png',
      '\\\\?\\Z:\\work\\review\\a.png'
    ]) {
      expect(personalZImageTarget(name, root)).toBeNull()
    }
    expect(personalZImageTarget('Z:/work/a.png', '\\\\host\\share')).toBeNull()
  }
)

it('rejects disguised or oversized image payloads', () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  expect(personalImageMime(png, 'png')).toBe('image/png')
  expect(() => personalImageMime(png, 'jpg')).toThrow()
  expect(() => personalImageMime(Buffer.from('<svg/>'), 'png')).toThrow()
  expect(() => personalImageMime(png.subarray(0, 12), 'png')).toThrow()
  png.writeUInt32BE(20000, 16)
  png.writeUInt32BE(20000, 20)
  expect(() => personalImageMime(png, 'png')).toThrow()
})

it('does not grant general file reads, log access or SSH reads', async () => {
  const filePath = 'Z:/work/review/a.png'
  const access = { kind: 'chat-image' }
  expect(await prepareChatImageRead({ filePath })).toBeNull()
  expect(await prepareChatImageRead({ filePath, access: { kind: 'user-file' } })).toBeNull()
  expect(await prepareChatImageRead({ filePath, access, includeLocalLogMetadata: true })).toBeNull()
  expect(await prepareChatImageRead({ filePath, access, connectionId: 'remote' })).toBeNull()
})
