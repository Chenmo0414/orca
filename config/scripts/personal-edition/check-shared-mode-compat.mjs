#!/usr/bin/env node
/**
 * Read-only sanitized compatibility check for Orca Personal shared & Bot/automation takeover modes.
 * Prints ONLY counts, schema versions, lock holder metadata, and disk headroom (no bodies/titles/keys).
 */
import { existsSync, readFileSync, statfsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

const SUPPORTED_AGENT_SCHEMA = 2
const SUPPORTED_PROFILE_SCHEMA = 3
const SUPPORTED_ORCH_SCHEMA = 58
const SUPPORTED_BOT_ITEMS_SCHEMA = 8
const SUPPORTED_BOT_WORK_SCHEMA = 0
const FINAL_AUTO_STATUSES = new Set([
  'completed',
  'dispatch_failed',
  'skipped_precheck',
  'skipped_missed',
  'skipped_unavailable',
  'skipped_needs_interactive_auth',
  'failed',
  'cancelled',
  'skipped',
  'superseded',
  'expired'
])

const { values } = parseArgs({
  options: {
    'shared-dir': {
      type: 'string',
      default: process.env.APPDATA ? join(process.env.APPDATA, 'orca') : ''
    },
    'personal-isolated-dir': {
      type: 'string',
      default: join(process.env.APPDATA || '.', 'OrcaPersonal')
    },
    'backup-dir': {
      type: 'string',
      default: join(process.env.LOCALAPPDATA || '.', 'OrcaPersonal', 'backups')
    }
  }
})

function readDbMeta(dbPath) {
  if (!existsSync(dbPath)) {
    return { exists: false }
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    const tableCount = db
      .prepare(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      )
      .get().c
    const bytes = statSync(dbPath).size
    const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0
    return { exists: true, userVersion, bytes, walBytes, tableCount }
  } finally {
    db.close()
  }
}

function readBotAndAutoSummary(profileDbPath) {
  if (!existsSync(profileDbPath)) {
    return { exists: false }
  }
  const db = new DatabaseSync(profileDbPath, { readOnly: true })
  try {
    const hasDocs = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_state_documents'")
      .get()
    if (!hasDocs) {
      return { exists: true, bots: 0, automations: { total: 0 } }
    }
    const botsRaw = JSON.parse(
      db.prepare("SELECT payload FROM profile_state_documents WHERE domain='bots'").get()
        ?.payload ?? '[]'
    )
    const autosRaw = JSON.parse(
      db.prepare("SELECT payload FROM profile_state_documents WHERE domain='automations'").get()
        ?.payload ?? '[]'
    )
    const botsArr = Array.isArray(botsRaw) ? botsRaw : Object.values(botsRaw)
    const autosArr = Array.isArray(autosRaw) ? autosRaw : Object.values(autosRaw)
    let enabled = 0
    let disabled = 0
    let botAutos = 0
    let projAutos = 0
    const schedulerOwners = {}
    const missedPolicies = {}
    for (const a of autosArr) {
      if (a?.enabled) {
        enabled++
      } else {
        disabled++
      }
      if (a?.bot) {
        botAutos++
      } else {
        projAutos++
      }
      const o = String(a?.schedulerOwner ?? 'unset')
      schedulerOwners[o] = (schedulerOwners[o] ?? 0) + 1
      const m = String(a?.missedRunPolicy ?? 'unset')
      missedPolicies[m] = (missedPolicies[m] ?? 0) + 1
    }
    let nonFinalRuns = 0
    const hasRuns = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_state_automation_runs'"
      )
      .get()
    if (hasRuns) {
      for (const r of db.prepare('SELECT payload FROM profile_state_automation_runs').all()) {
        try {
          const st = String(JSON.parse(r.payload ?? '{}').status ?? '')
          if (st && !FINAL_AUTO_STATUSES.has(st)) {
            nonFinalRuns++
          }
        } catch {}
      }
    }
    return {
      exists: true,
      bots: botsArr.length,
      automations: {
        total: autosArr.length,
        enabled,
        disabled,
        botAutos,
        projAutos,
        schedulerOwners,
        missedPolicies
      },
      nonFinalRuns
    }
  } finally {
    db.close()
  }
}

function readOrchInFlight(orchPath) {
  if (!existsSync(orchPath)) {
    return {
      exists: false,
      dispatchedBreakdown: { total: 0, settled: 0, working: 0, resting: 0, gone: 0, unknown: 0 },
      unsettledDispatched: 0,
      unackedDeliveries: 0
    }
  }
  const db = new DatabaseSync(orchPath, { readOnly: true })
  try {
    const has = (name) =>
      Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
    const unackedDeliveries = has('deliveries')
      ? db.prepare("SELECT COUNT(*) AS c FROM deliveries WHERE status!='acknowledged'").get().c
      : 0
    const bd = { total: 0, settled: 0, working: 0, resting: 0, gone: 0, unknown: 0 }
    if (has('tasks')) {
      const rows = db
        .prepare("SELECT id, run_id, completed_at FROM tasks WHERE status='dispatched'")
        .all()
      bd.total = rows.length
      const finalDc = new Set([
        'completed',
        'failed',
        'cancelled',
        'abandoned',
        'stopped',
        'superseded'
      ])
      const finalDf = new Set(['succeeded', 'failed', 'stopped', 'abandoned'])
      for (const t of rows) {
        if (t.completed_at) {
          bd.settled++
          continue
        }
        const dc = has('dispatch_contexts')
          ? db
              .prepare(
                'SELECT id, status, completed_at, termination_reason FROM dispatch_contexts WHERE task_id=? ORDER BY rowid DESC LIMIT 1'
              )
              .get(t.id)
          : null
        if (dc && (dc.completed_at || dc.termination_reason || finalDc.has(dc.status))) {
          bd.settled++
          continue
        }
        const df =
          dc && has('worker_dock_facts')
            ? db
                .prepare('SELECT state, settlement FROM worker_dock_facts WHERE dispatch_id=?')
                .get(dc.id)
            : null
        if (
          df &&
          (finalDf.has(df.state) ||
            (df.settlement && df.settlement !== 'open' && df.settlement !== 'pending'))
        ) {
          bd.settled++
          continue
        }
        if (has('messages') && t.run_id) {
          const hit = db
            .prepare(
              "SELECT 1 FROM messages WHERE type='worker_done' AND run_id=? AND (payload LIKE ? OR payload LIKE ?) LIMIT 1"
            )
            .get(t.run_id, `%${String(t.id)}%`, dc ? `%${String(dc.id)}%` : '%__NO_DISPATCH__%')
          if (hit) {
            bd.settled++
            continue
          }
        }
        const wp =
          dc && has('worker_presence')
            ? db.prepare('SELECT presence FROM worker_presence WHERE dispatch_id=?').get(dc.id)
            : null
        if (wp?.presence === 'gone') {
          bd.gone++
        } else if (wp?.presence === 'working') {
          bd.working++
        } else if (wp?.presence === 'resting') {
          bd.resting++
        } else {
          bd.unknown++
        }
      }
    }
    return {
      exists: true,
      dispatchedBreakdown: bd,
      unsettledDispatched: bd.working + bd.resting + bd.gone + bd.unknown,
      unackedDeliveries
    }
  } finally {
    db.close()
  }
}

function readSessionIds(dbPath) {
  if (!existsSync(dbPath)) {
    return new Set()
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_session_records'")
        .get()
    ) {
      return new Set()
    }
    return new Set(
      db
        .prepare('SELECT session_id FROM agent_session_records')
        .all()
        .map((r) => r.session_id)
    )
  } finally {
    db.close()
  }
}

function readLockSummary(sharedDir) {
  const lockPath = join(sharedDir, 'orcad.lock')
  if (!existsSync(lockPath)) {
    return { exists: false, alive: false }
  }
  try {
    const rec = JSON.parse(readFileSync(lockPath, 'utf8'))
    const pid = Number(rec.pid)
    let alive = false
    try {
      process.kill(pid, 0)
      alive = true
    } catch (e) {
      alive = e?.code === 'EPERM'
    }
    return {
      exists: true,
      pid,
      role: rec.role ?? 'legacy',
      version: rec.version ?? 'unknown',
      acquiredAt: rec.acquiredAt ?? null,
      alive
    }
  } catch {
    return { exists: true, unreadable: true, alive: true }
  }
}

const sharedDir = resolve(values['shared-dir'])
const isolatedDir = resolve(values['personal-isolated-dir'])
const backupAnchor = existsSync(resolve(values['backup-dir']))
  ? resolve(values['backup-dir'])
  : resolve(values['backup-dir'], '..')

let activeProfileId = 'local-default'
try {
  const idx = JSON.parse(readFileSync(join(sharedDir, 'orca-profile-index.json'), 'utf8'))
  if (typeof idx.activeProfileId === 'string' && idx.activeProfileId.trim()) {
    activeProfileId = idx.activeProfileId.trim()
  }
} catch {}

const agentDb = join(sharedDir, 'agent-session-domain.db')
const profileDb = join(sharedDir, 'profiles', activeProfileId, 'profile-state.db')
const orchDb = join(sharedDir, 'orchestration.db')
const botItemsDb = join(sharedDir, 'bot-items.sqlite')
const botWorkDb = join(sharedDir, 'bot-work.sqlite')

const agentMeta = readDbMeta(agentDb)
const profileMeta = readDbMeta(profileDb)
const orchMeta = readDbMeta(orchDb)
const botItemsMeta = readDbMeta(botItemsDb)
const botWorkMeta = readDbMeta(botWorkDb)
const lock = readLockSummary(sharedDir)
const botAuto = readBotAndAutoSummary(profileDb)
const orchInFlight = readOrchInFlight(orchDb)

const officialIds = readSessionIds(agentDb)
const isolatedIds = readSessionIds(join(isolatedDir, 'agent-session-domain.db'))
let onlyInIsolated = 0
let onlyInOfficial = 0
for (const id of isolatedIds) {
  if (!officialIds.has(id)) {
    onlyInIsolated++
  }
}
for (const id of officialIds) {
  if (!isolatedIds.has(id)) {
    onlyInOfficial++
  }
}

let freeBytes = 0
try {
  const s = statfsSync(backupAnchor)
  freeBytes = Number(s.bavail) * Number(s.bsize)
} catch {}
const requiredBytes =
  [agentMeta, profileMeta, orchMeta, botItemsMeta, botWorkMeta].reduce(
    (sum, m) => sum + (m.bytes ?? 0) + (m.walBytes ?? 0),
    0
  ) +
  256 * 1024 * 1024

const chatSchemaOk =
  (!agentMeta.exists ||
    agentMeta.userVersion === 0 ||
    agentMeta.userVersion === SUPPORTED_AGENT_SCHEMA) &&
  (!profileMeta.exists ||
    profileMeta.userVersion === 0 ||
    profileMeta.userVersion === SUPPORTED_PROFILE_SCHEMA)
const takeoverSchemaOk =
  chatSchemaOk &&
  (!orchMeta.exists || orchMeta.userVersion <= SUPPORTED_ORCH_SCHEMA) &&
  (!botItemsMeta.exists || botItemsMeta.userVersion <= SUPPORTED_BOT_ITEMS_SCHEMA) &&
  (!botWorkMeta.exists || botWorkMeta.userVersion <= SUPPORTED_BOT_WORK_SCHEMA)
const spaceOk = freeBytes >= requiredBytes

const takeoverBlockers = [
  ...(lock.alive ? ['lock_held_by_live_process'] : []),
  ...(!takeoverSchemaOk ? ['schema_incompatible'] : []),
  ...(!spaceOk ? ['insufficient_disk_space'] : []),
  ...((botAuto.nonFinalRuns ?? 0) > 0 ? ['non_final_automation_runs'] : []),
  ...(orchInFlight.unsettledDispatched > 0 ? ['unsettled_dispatched_orchestration_tasks'] : []),
  ...(orchInFlight.unackedDeliveries > 0 ? ['unacked_deliveries'] : [])
]

process.stdout.write(
  `${JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      mode: 'read-only-no-write',
      privacy: 'sanitized-counts-and-versions-only',
      sharedDir,
      activeProfileId,
      lock,
      schemas: {
        agentSessionDomain: { ...agentMeta, supported: SUPPORTED_AGENT_SCHEMA },
        profileState: { ...profileMeta, supported: SUPPORTED_PROFILE_SCHEMA },
        orchestration: { ...orchMeta, supported: SUPPORTED_ORCH_SCHEMA },
        botItems: { ...botItemsMeta, supported: SUPPORTED_BOT_ITEMS_SCHEMA },
        botWork: { ...botWorkMeta, supported: SUPPORTED_BOT_WORK_SCHEMA },
        chatCompatible: chatSchemaOk,
        takeoverCompatible: takeoverSchemaOk
      },
      botsAndAutomations: botAuto,
      orchestrationInFlight: orchInFlight,
      isolatedDiffCounts: {
        officialSessions: officialIds.size,
        isolatedPersonalSessions: isolatedIds.size,
        onlyInIsolatedPersonal: onlyInIsolated,
        onlyInOfficial
      },
      backupSpace: { anchor: backupAnchor, freeBytes, requiredBytes, ok: spaceOk },
      canLaunchSharedNow: chatSchemaOk && spaceOk && !lock.alive,
      canTakeoverBotsNow: takeoverBlockers.length === 0,
      takeoverBlockers
    },
    null,
    2
  )}\n`
)
