import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import {
  checkTakeoverInFlightWork,
  classifyDispatchedTasks
} from './personal-shared-data-preflight'

const dirs: string[] = []
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'orca-preflight-test-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function setupOrch(dir: string, sql: string): void {
  const db = new Database(join(dir, 'orchestration.db'))
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, completed_at TEXT);
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, task_id TEXT, status TEXT, completed_at TEXT, termination_reason TEXT);
    CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, state TEXT, settlement TEXT);
    CREATE TABLE worker_presence (dispatch_id TEXT PRIMARY KEY, presence TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, run_id TEXT, type TEXT, payload TEXT);
    CREATE TABLE deliveries (id TEXT PRIMARY KEY, status TEXT);
    ${sql}
  `)
  db.close()
}

describe('personal-shared-data-preflight authoritative task classification', () => {
  it('allows takeover when dispatched tasks are authoritatively settled', () => {
    const dir = makeDir()
    setupOrch(
      dir,
      `
      INSERT INTO tasks VALUES ('t1','r1','dispatched','2026-12-20T00:00:00Z');
      INSERT INTO tasks VALUES ('t2','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('d2','t2','completed',NULL,NULL);
      INSERT INTO tasks VALUES ('t3','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('d3','t3','dispatched',NULL,NULL);
      INSERT INTO worker_dock_facts VALUES ('d3','succeeded',NULL);
      INSERT INTO tasks VALUES ('t4','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('d4','t4','dispatched',NULL,NULL);
      INSERT INTO messages VALUES ('m4','r1','worker_done','{"taskId":"t4"}');
      `
    )
    const db = new Database(join(dir, 'orchestration.db'), { readonly: true })
    expect(classifyDispatchedTasks(db)).toEqual({
      total: 4,
      settled: 4,
      working: 0,
      resting: 0,
      gone: 0,
      unknown: 0
    })
    db.close()
    expect(checkTakeoverInFlightWork(dir, join(dir, 'profile-state.db'))).toBeNull()
  })

  it('refuses working, resting, gone, and unknown unsettled tasks with exact breakdown', () => {
    const dir = makeDir()
    setupOrch(
      dir,
      `
      INSERT INTO tasks VALUES ('tw','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('dw','tw','dispatched',NULL,NULL);
      INSERT INTO worker_presence VALUES ('dw','working');
      INSERT INTO tasks VALUES ('tr','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('dr','tr','dispatched',NULL,NULL);
      INSERT INTO worker_presence VALUES ('dr','resting');
      INSERT INTO tasks VALUES ('tg','r1','dispatched',NULL);
      INSERT INTO dispatch_contexts VALUES ('dg','tg','dispatched',NULL,NULL);
      INSERT INTO worker_presence VALUES ('dg','gone');
      INSERT INTO tasks VALUES ('tu','r1','dispatched',NULL);
      `
    )
    const msg = checkTakeoverInFlightWork(dir, join(dir, 'profile-state.db'))
    expect(msg).toContain('4 unsettled dispatched orchestration task(s)')
    expect(msg).toContain('working=1, resting=1, gone=1, unknown=1, settledIgnored=0')
  })

  it('refuses unacknowledged deliveries and non-final automation runs', () => {
    const dir = makeDir()
    setupOrch(dir, "INSERT INTO deliveries VALUES ('dl1','pending');")
    expect(checkTakeoverInFlightWork(dir, join(dir, 'profile-state.db'))).toContain(
      '1 unacknowledged delivery'
    )
    const dir2 = makeDir()
    const pdb = new Database(join(dir2, 'profile-state.db'))
    pdb.exec(
      `CREATE TABLE profile_state_automation_runs (run_id TEXT PRIMARY KEY, payload TEXT); INSERT INTO profile_state_automation_runs VALUES ('a1','{"status":"running"}');`
    )
    pdb.close()
    expect(checkTakeoverInFlightWork(dir2, join(dir2, 'profile-state.db'))).toContain(
      '1 non-final automation run'
    )
  })
})
