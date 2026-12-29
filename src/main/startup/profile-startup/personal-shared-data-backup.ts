import { errorMessage } from '#shared/errors/error-message'
// Consistent WAL-safe backups covering shared DBs, index, attachments, and (Mode 3) Bot/orchestration state.
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import Database from '../../sqlite/sync-database'

export type BackupManifestFile = {
  rel: string
  kind: 'sqlite' | 'index' | 'json' | 'attachment' | 'bot-file'
  bytes: number
  sha256: string
  quickCheck?: string
}

export type SharedBackupResult =
  | { ok: true; backupPath: string }
  | { ok: false; code: 'insufficient_disk_space' | 'backup_failed'; diagnostic: string }

function fileSizeWithWal(dbPath: string): number {
  return ['', '-wal'].reduce(
    (sum, s) => (existsSync(`${dbPath}${s}`) ? sum + statSync(`${dbPath}${s}`).size : sum),
    0
  )
}

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

function walkFiles(root: string): string[] {
  if (!existsSync(root)) {
    return []
  }
  const out: string[] = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        out.push(full)
      }
    }
  }
  out.sort()
  return out
}

function verifyAttachmentClaims(agentDbBackup: string, backupAttachmentsDir: string) {
  if (!existsSync(agentDbBackup)) {
    return { claimed: 0, missing: 0 }
  }
  const db = new Database(agentDbBackup, { readonly: true, fileMustExist: true })
  try {
    const has = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_session_attachment_claims'"
      )
      .get()
    if (!has) {
      return { claimed: 0, missing: 0 }
    }
    const rows = db.prepare('SELECT DISTINCT upload_id FROM agent_session_attachment_claims').all()
    let missing = 0
    for (const row of rows) {
      if (
        typeof row.upload_id !== 'string' ||
        !row.upload_id ||
        !existsSync(join(backupAttachmentsDir, row.upload_id))
      ) {
        missing++
      }
    }
    return { claimed: rows.length, missing }
  } finally {
    db.close()
  }
}

export function backupSharedDataRoot(options: {
  sharedDataDir: string
  activeProfileId: string
  backupRoot: string
  marginBytes: number
  includeTakeoverState?: boolean
}): SharedBackupResult {
  const {
    sharedDataDir,
    activeProfileId,
    backupRoot,
    marginBytes,
    includeTakeoverState = false
  } = options
  const dbRels = [
    'agent-session-domain.db',
    join('profiles', activeProfileId, 'profile-state.db'),
    ...(includeTakeoverState ? ['orchestration.db', 'bot-items.sqlite', 'bot-work.sqlite'] : [])
  ]
  const dbEntries = dbRels
    .map((rel) => ({ src: join(sharedDataDir, rel), rel }))
    .filter((e) => existsSync(e.src))
  const jsonEntries = [
    ...['orca-profile-index.json', 'orca-profile-index.json.bak'].map((rel) => ({
      rel,
      kind: 'index' as const
    })),
    ...(includeTakeoverState
      ? ['bot-look-around.json', 'bot-access-requests-seen.json'].map((rel) => ({
          rel,
          kind: 'json' as const
        }))
      : [])
  ]
    .map((e) => ({ ...e, src: join(sharedDataDir, e.rel) }))
    .filter((e) => existsSync(e.src))

  const dirGroups = [
    { name: 'agent-session-attachments', kind: 'attachment' as const },
    ...(includeTakeoverState
      ? [
          { name: 'bot-memory-history', kind: 'bot-file' as const },
          { name: 'bot-linked-skills', kind: 'bot-file' as const },
          { name: 'bot-slack-icons', kind: 'bot-file' as const }
        ]
      : [])
  ].map((g) => ({
    ...g,
    root: join(sharedDataDir, g.name),
    files: walkFiles(join(sharedDataDir, g.name))
  }))

  const dirFileCount = dirGroups.reduce((s, g) => s + g.files.length, 0)
  if (dbEntries.length === 0 && jsonEntries.length === 0 && dirFileCount === 0) {
    return { ok: true, backupPath: backupRoot }
  }
  const checkAnchor = existsSync(backupRoot) ? backupRoot : dirname(backupRoot)
  if (!existsSync(checkAnchor)) {
    return {
      ok: false,
      code: 'backup_failed',
      diagnostic: `Backup root parent missing: ${checkAnchor}`
    }
  }
  const totalBytes =
    dbEntries.reduce((s, e) => s + fileSizeWithWal(e.src), 0) +
    jsonEntries.reduce((s, e) => s + statSync(e.src).size, 0) +
    dirGroups.reduce((s, g) => s + g.files.reduce((a, p) => a + statSync(p).size, 0), 0)

  let freeBytes: number
  try {
    const fsStats = statfsSync(checkAnchor)
    freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize)
  } catch (error) {
    return {
      ok: false,
      code: 'backup_failed',
      diagnostic: `Cannot inspect free space at ${checkAnchor}: ${errorMessage(error)}`
    }
  }
  if (freeBytes < totalBytes + marginBytes) {
    return {
      ok: false,
      code: 'insufficient_disk_space',
      diagnostic: `Insufficient space for backup (need ${totalBytes + marginBytes}, free ${freeBytes} bytes).`
    }
  }
  const backupPath = join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-'))
  const files: BackupManifestFile[] = []
  try {
    mkdirSync(backupPath, { recursive: true })
    for (const entry of dbEntries) {
      const dst = join(backupPath, entry.rel)
      mkdirSync(dirname(dst), { recursive: true })
      const srcDb = new Database(entry.src, { timeout: 5_000 })
      try {
        srcDb.prepare('VACUUM INTO ?').run(dst)
      } finally {
        srcDb.close()
      }
      const verifyDb = new Database(dst, { readonly: true, fileMustExist: true })
      const qc = String(verifyDb.pragma('quick_check', { simple: true }))
      verifyDb.close()
      if (qc !== 'ok') {
        throw new Error(`Backup quick_check failed for ${entry.rel}: ${qc}`)
      }
      files.push({
        rel: entry.rel,
        kind: 'sqlite',
        bytes: statSync(dst).size,
        sha256: sha256File(dst),
        quickCheck: qc
      })
    }
    for (const entry of jsonEntries) {
      const dst = join(backupPath, entry.rel)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(entry.src, dst)
      files.push({
        rel: entry.rel,
        kind: entry.kind,
        bytes: statSync(dst).size,
        sha256: sha256File(dst)
      })
    }
    for (const group of dirGroups) {
      for (const src of group.files) {
        const rel = join(group.name, relative(group.root, src))
        const dst = join(backupPath, rel)
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
        files.push({ rel, kind: group.kind, bytes: statSync(dst).size, sha256: sha256File(dst) })
      }
    }
    const claims = verifyAttachmentClaims(
      join(backupPath, 'agent-session-domain.db'),
      join(backupPath, 'agent-session-attachments')
    )
    const manifest = {
      manifestVersion: includeTakeoverState ? 3 : 2,
      mode: includeTakeoverState ? 'shared-takeover' : 'shared-chat-only',
      createdAt: new Date().toISOString(),
      sharedDataDir,
      activeProfileId,
      attachmentClaims: claims,
      coverageBoundary: {
        included: [
          ...dbRels.map((r) => `${r} (WAL-merged VACUUM INTO)`),
          ...jsonEntries.map((e) => e.rel),
          ...dirGroups.map((g) => `${g.name}/`)
        ],
        excluded: [
          'credentials/account homes (codex-accounts, antigravity-accounts, claude-profiles, telegram tokens)',
          'Chromium sessionData/Cache/logs/Local Storage'
        ]
      },
      files
    }
    writeFileSync(
      join(backupPath, 'backup-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8'
    )
    return { ok: true, backupPath }
  } catch (error) {
    try {
      rmSync(backupPath, { recursive: true, force: true })
    } catch {}
    return {
      ok: false,
      code: 'backup_failed',
      diagnostic: `Consistent backup failed: ${errorMessage(error)}`
    }
  }
}
