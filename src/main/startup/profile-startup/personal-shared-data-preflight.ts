// Read-only schema compatibility and authoritative in-flight work checks for shared & takeover modes.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Database from '../../sqlite/sync-database'
import { JOURNAL_DOMAIN_SCHEMA_VERSION } from '../../native-chat/agent-session-journal/database/journal-domain-migrations'
import { PROFILE_STATE_DATABASE_SCHEMA_VERSION } from '../../persistence/profile-state/database/profile-state-database-schema'
import { SCHEMA_VERSION as ORCHESTRATION_SCHEMA_VERSION } from '../../runtime/orchestration/db/contract-constants'
import { BOT_ITEMS_MIGRATIONS } from '../../bots/items/bot-items-schema'

const FINAL_AUTOMATION_STATUSES = new Set([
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
const FINAL_DISPATCH_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'abandoned',
  'stopped',
  'superseded'
])
const FINAL_DOCK_STATES = new Set(['succeeded', 'failed', 'stopped', 'abandoned'])
const GONE_PRESENCES = new Set(['gone', 'exited', 'dead', 'stopped', 'ended'])
const ACTIVE_PRESENCES = new Set(['working', 'live', 'active', 'running'])

export type DispatchedTaskBreakdown = {
  total: number
  settled: number
  working: number
  resting: number
  gone: number
  unknown: number
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function checkDbSchema(
  dbPath: string,
  expectedMax: number,
  label: string,
  exact = false
): string | null {
  if (!existsSync(dbPath)) {
    return null
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5_000 })
  try {
    const version = Number(db.pragma('user_version', { simple: true }) ?? 0)
    if (version > expectedMax) {
      return `${label} (${dbPath}) has newer schema user_version=${version} (supported max ${expectedMax}). Refusing shared write.`
    }
    if (exact && version !== 0 && version !== expectedMax) {
      return `${label} (${dbPath}) has incompatible schema user_version=${version} (expected 0 or ${expectedMax}).`
    }
    return null
  } finally {
    db.close()
  }
}

export function checkSharedSchemas(
  sharedDir: string,
  profileDb: string,
  takeoverBots: boolean
): string | null {
  const agentDb = join(sharedDir, 'agent-session-domain.db')
  return (
    checkDbSchema(agentDb, JOURNAL_DOMAIN_SCHEMA_VERSION, 'agent-session-domain.db', true) ??
    checkDbSchema(profileDb, PROFILE_STATE_DATABASE_SCHEMA_VERSION, 'profile-state.db', true) ??
    (takeoverBots
      ? (checkDbSchema(
          join(sharedDir, 'orchestration.db'),
          ORCHESTRATION_SCHEMA_VERSION,
          'orchestration.db'
        ) ??
        checkDbSchema(
          join(sharedDir, 'bot-items.sqlite'),
          BOT_ITEMS_MIGRATIONS.length,
          'bot-items.sqlite'
        ) ??
        checkDbSchema(join(sharedDir, 'bot-work.sqlite'), 0, 'bot-work.sqlite'))
      : null)
  )
}

/** Classifies tasks.status='dispatched' using authoritative tables only (never age or process name). */
export function classifyDispatchedTasks(odb: Database.Database): DispatchedTaskBreakdown {
  const out: DispatchedTaskBreakdown = {
    total: 0,
    settled: 0,
    working: 0,
    resting: 0,
    gone: 0,
    unknown: 0
  }
  if (!tableExists(odb, 'tasks')) {
    return out
  }
  const hasDc = tableExists(odb, 'dispatch_contexts')
  const hasWp = tableExists(odb, 'worker_presence')
  const hasDf = tableExists(odb, 'worker_dock_facts')
  const hasMsgs = tableExists(odb, 'messages')
  const taskCols = odb
    .prepare('PRAGMA table_info(tasks)')
    .all()
    .map((c) => c.name)
  const hasTaskCompletedAt = taskCols.includes('completed_at')
  const hasTaskRunId = taskCols.includes('run_id')
  const selectCols = [
    'id',
    ...(hasTaskRunId ? ['run_id'] : []),
    ...(hasTaskCompletedAt ? ['completed_at'] : [])
  ].join(', ')
  const rows = odb.prepare(`SELECT ${selectCols} FROM tasks WHERE status = 'dispatched'`).all()
  out.total = rows.length
  for (const t of rows) {
    if (t.completed_at) {
      out.settled++
      continue
    }
    const dc = hasDc
      ? odb
          .prepare(
            'SELECT id, status, completed_at, termination_reason FROM dispatch_contexts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1'
          )
          .get(t.id)
      : undefined
    if (
      dc &&
      (dc.completed_at ||
        dc.termination_reason ||
        (dc.status && FINAL_DISPATCH_STATUSES.has(String(dc.status))))
    ) {
      out.settled++
      continue
    }
    const df =
      dc && hasDf
        ? odb
            .prepare('SELECT state, settlement FROM worker_dock_facts WHERE dispatch_id = ?')
            .get(dc.id)
        : undefined
    if (
      df &&
      ((df.state && FINAL_DOCK_STATES.has(String(df.state))) ||
        (df.settlement && df.settlement !== 'open' && df.settlement !== 'pending'))
    ) {
      out.settled++
      continue
    }
    if (hasMsgs && t.run_id) {
      const doneHit = odb
        .prepare(
          "SELECT 1 FROM messages WHERE type = 'worker_done' AND run_id = ? AND (payload LIKE ? OR payload LIKE ?) LIMIT 1"
        )
        .get(t.run_id, `%${String(t.id)}%`, dc ? `%${String(dc.id)}%` : '%__NO_DISPATCH__%')
      if (doneHit) {
        out.settled++
        continue
      }
    }
    const wp =
      dc && hasWp
        ? odb.prepare('SELECT presence FROM worker_presence WHERE dispatch_id = ?').get(dc.id)
        : undefined
    const p = String(wp?.presence ?? '')
    if (GONE_PRESENCES.has(p)) {
      out.gone++
    } else if (ACTIVE_PRESENCES.has(p)) {
      out.working++
    } else if (p === 'resting') {
      out.resting++
    } else {
      out.unknown++
    }
  }
  return out
}

export function checkTakeoverInFlightWork(sharedDir: string, profileDb: string): string | null {
  if (existsSync(profileDb)) {
    const pdb = new Database(profileDb, { readonly: true, fileMustExist: true, timeout: 5_000 })
    try {
      if (tableExists(pdb, 'profile_state_automation_runs')) {
        let nonFinal = 0
        for (const row of pdb.prepare('SELECT payload FROM profile_state_automation_runs').all()) {
          try {
            const record: { status?: unknown } = JSON.parse(String(row.payload ?? '{}'))
            if (
              typeof record.status !== 'string' ||
              !FINAL_AUTOMATION_STATUSES.has(record.status)
            ) {
              nonFinal++
            }
          } catch {
            nonFinal++
          }
        }
        if (nonFinal > 0) {
          return `Cannot take over while ${nonFinal} non-final automation run(s) remain in profile-state.db.`
        }
      }
    } finally {
      pdb.close()
    }
  }
  const orchDb = join(sharedDir, 'orchestration.db')
  if (existsSync(orchDb)) {
    const odb = new Database(orchDb, { readonly: true, fileMustExist: true, timeout: 5_000 })
    try {
      if (tableExists(odb, 'deliveries')) {
        const unacked = Number(
          odb.prepare("SELECT COUNT(*) AS c FROM deliveries WHERE status != 'acknowledged'").get()
            ?.c ?? 0
        )
        if (unacked > 0) {
          return `Cannot take over while ${unacked} unacknowledged delivery row(s) remain in orchestration.db.`
        }
      }
      const bd = classifyDispatchedTasks(odb)
      const blocking = bd.working + bd.resting + bd.gone + bd.unknown
      if (blocking > 0) {
        return `Cannot take over while ${blocking} unsettled dispatched orchestration task(s) remain (working=${bd.working}, resting=${bd.resting}, gone=${bd.gone}, unknown=${bd.unknown}, settledIgnored=${bd.settled}). Finalize or stop them in Official Orca before switching to Mode 3.`
      }
    } finally {
      odb.close()
    }
  }
  return null
}
