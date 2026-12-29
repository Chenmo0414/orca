import { describe, expect, it } from 'vitest'
import {
  PERSONAL_EDITION_DEFAULT_WS_PORT,
  PERSONAL_EDITION_SHARED_TAKEOVER_DEFAULT_WS_PORT,
  assertPersonalUserDataIsolated,
  isPersonalEdition,
  resolvePersonalEditionDefaultWsPort,
  shouldAllowPersonalHookInstall
} from './personal-edition'

describe('personal-edition isolation boundaries', () => {
  it('respects explicit env override over packaged metadata', () => {
    expect(isPersonalEdition({ ORCA_PERSONAL_EDITION: '1' })).toBe(true)
    expect(isPersonalEdition({ ORCA_PERSONAL_EDITION: '0' })).toBe(false)
  })

  it('defaults to isolated websocket port 6868 and shared takeover port 6768', () => {
    expect(resolvePersonalEditionDefaultWsPort({})).toBe(PERSONAL_EDITION_DEFAULT_WS_PORT)
    expect(resolvePersonalEditionDefaultWsPort({}, { sharedTakeover: true })).toBe(
      PERSONAL_EDITION_SHARED_TAKEOVER_DEFAULT_WS_PORT
    )
    expect(resolvePersonalEditionDefaultWsPort({ ORCA_RUNTIME_PORT: '6899' })).toBe(6899)
    expect(
      resolvePersonalEditionDefaultWsPort({ ORCA_RUNTIME_PORT: '6899' }, { sharedTakeover: true })
    ).toBe(6899)
    expect(resolvePersonalEditionDefaultWsPort({ ORCA_RUNTIME_PORT: 'invalid' })).toBe(6868)
    expect(resolvePersonalEditionDefaultWsPort({ ORCA_RUNTIME_PORT: '70000' })).toBe(6868)
  })

  it('blocks hook installation unless explicitly opted in', () => {
    expect(shouldAllowPersonalHookInstall({})).toBe(false)
    expect(shouldAllowPersonalHookInstall({ ORCA_PERSONAL_INSTALL_HOOKS: '1' })).toBe(true)
  })

  it('refuses userData paths overlapping official Orca directories', () => {
    const env = {
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\demo'
    }
    expect(() =>
      assertPersonalUserDataIsolated('C:\\Users\\demo\\AppData\\Roaming\\orca', env, 'win32')
    ).toThrow(/protected Orca directory/)
    expect(() =>
      assertPersonalUserDataIsolated(
        'C:\\Users\\demo\\AppData\\Roaming\\Orca\\profiles',
        env,
        'win32'
      )
    ).toThrow(/protected Orca directory/)
    expect(() =>
      assertPersonalUserDataIsolated('C:\\Users\\demo\\AppData\\Local\\orca\\daemon', env, 'win32')
    ).toThrow(/protected Orca directory/)
    expect(() =>
      assertPersonalUserDataIsolated('C:\\Users\\demo\\.orca\\bots', env, 'win32')
    ).toThrow(/protected Orca directory/)
    expect(
      assertPersonalUserDataIsolated('D:\\orca-personal\\data\\user-data', env, 'win32')
    ).toContain('orca-personal')
  })
})
