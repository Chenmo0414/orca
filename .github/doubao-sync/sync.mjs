import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const branch = 'codex/doubao-windows'
const upstream = 'stablyai/orca'
const fork = 'Chenmo0414/orca'
const dry = process.argv.includes('--dry-run')
const scratch = mkdtempSync(join(tmpdir(), 'orca-sync-'))
const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'staged'), GIT_TERMINAL_PROMPT: '0' }
function run(program, args, allowed = [0], input) {
  const r = spawnSync(program, args, {
    encoding: 'utf8',
    env,
    input,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  })
  if (!allowed.includes(r.status)) {
    throw new Error(`${program} ${args[0]} failed: ${r.stderr?.slice(-700)}`)
  }
  return r.stdout.trim()
}
const git = (...args) => run('git', args)
const info = (name) => JSON.parse(run('gh', ['api', `repos/${name}/releases/latest`]))
const v = (s) => {
  assert.match(s, /^v[0-9]+\.[0-9]+\.[0-9]+$/)
  return s.slice(1).split('.').map(Number)
}
const compare = (a, b) => v(a).reduce((d, n, i) => d || n - v(b)[i], 0)
const key = (k, v) => {
  if (!dry) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`)
  }
}
function main() {
  if (!dry) {
    assert.equal(process.env.GITHUB_REPOSITORY, fork)
  }
  const official = info(upstream)
  const target = official.tag_name
  v(target)
  assert.ok(
    !official.draft &&
      !official.prerelease &&
      official.assets.some((a) => a.state === 'uploaded' && /windows.*setup.*exe$/i.test(a.name)),
    'Missing stable Windows upstream'
  )
  const old = info(fork)
  assert.match(old.tag_name, /^v\d+\.\d+\.\d+-personal\.\d+$/)
  const previous = old.tag_name.split('-')[0]
  console.log(`Official ${target}, published ${old.tag_name}`)
  key('tag', target)
  if (compare(target, previous) === 0) {
    key('changed', 'false')
    return
  }
  assert.ok(compare(target, previous) > 0, 'Upstream moved backwards')
  if (!dry) {
    git('fetch', '--no-tags', '--depth=32', 'origin', `refs/heads/${branch}`)
  }
  const head = git('rev-parse', dry ? 'HEAD' : 'FETCH_HEAD')
  assert.match(old.target_commitish, /^[0-9a-f]{40}$/)
  assert.equal(
    git('merge-base', old.target_commitish, head),
    old.target_commitish,
    'Not descended from last release'
  )
  const version = JSON.parse(git('show', `${head}:package.json`)).version
  if (`v${version}` === target) {
    throw new Error(
      'Source already integrated but not published. Inspect the release workflow before retrying.'
    )
  }
  assert.equal(`v${version}`, previous, 'Unexpected release branch version')
  if (!dry) {
    git(
      'fetch',
      '--no-tags',
      '--depth=1',
      'https://github.com/stablyai/orca.git',
      ...[previous, target].map((tag) => `refs/tags/${tag}:refs/tags/${tag}`)
    )
  }
  const base = git('rev-parse', `${previous}^{commit}`)
  const next = git('rev-parse', `${target}^{commit}`)
  const recorded = run('git', ['show', `${head}:.orca-upstream.json`], [0, 128])
  if (recorded) {
    assert.equal(JSON.parse(recorded).commit, base, 'Previously recorded upstream tag moved')
  } else {
    assert.equal(base, '27524a42ce82a97ec55cf1ea27f0c7c4179a1dd2')
  }
  assert.equal(`v${JSON.parse(git('show', `${next}:package.json`)).version}`, target)
  const result = run(
    'git',
    ['merge-tree', '--write-tree', '--name-only', `--merge-base=${base}`, head, next],
    [0, 1]
  )
  const [tree, ...conflicts] = result.split(/\r?\n\r?\n/)[0].split(/\r?\n/)
  assert.match(tree, /^[0-9a-f]{40}$/)
  console.log('Three-way integration:', base, head, next, 'conflicts:', conflicts.length)
  const recipe = join(import.meta.dirname, `${target.slice(1)}.json`)
  git('read-tree', tree)
  const protectedPaths = ['.github/workflows', '.github/doubao-sync']
  const restore = (from, paths) => {
    for (const path of paths) {
      if (git('ls-files', '--', path) || git('ls-tree', from, '--', path)) {
        git('restore', '--staged', `--source=${from}`, '--', path)
      }
    }
  }
  if (existsSync(recipe)) {
    const rule = JSON.parse(readFileSync(recipe, 'utf8'))
    assert.equal(rule.previous, base)
    assert.equal(rule.next, next)
    assert.deepEqual(
      conflicts.sort(),
      rule.conflicts.sort(),
      'Conflicts differ from reviewed resolution'
    )
    restore(next, conflicts)
    git(
      'apply',
      '--cached',
      '--unidiff-zero',
      '--whitespace=error',
      join(import.meta.dirname, `${target.slice(1)}.patch`)
    )
    restore(rule.reviewedBase, protectedPaths)
    assert.equal(git('write-tree'), rule.outputTree, 'Integration differs from reviewed tree')
  } else {
    assert.deepEqual(conflicts, [], 'Resolve new conflicts before releasing')
  }
  restore(head, protectedPaths)
  const record = `${JSON.stringify(
    { tag: target, commit: next, previous, base, release: official.html_url },
    null,
    2
  )}\n`
  const oid = run('git', ['hash-object', '-w', '--stdin'], [0], record)
  git('update-index', '--add', '--cacheinfo', '100644', oid, '.orca-upstream.json')
  const merged = git('write-tree')
  assert.equal(git('diff', '--name-only', head, merged, '--', ...protectedPaths), '')
  assert.equal(JSON.parse(git('show', `${merged}:package.json`)).version, target.slice(1))
  for (const path of [
    'src/main/doubao/doubao-acp-launch-spec.ts',
    'src/main/updater/lifecycle/managed-updates.ts',
    'src/main/startup/profile-startup/personal-profile-worker-entry.ts',
    'src/main/startup/profile-startup/personal-shared-data-backup.ts',
    'src/main/ipc/filesystem/reads/personal-z-chat-image.ts',
    'config/scripts/personal-edition/desktop-entry.mjs',
    'native/windows-cli-launcher/src/main.rs'
  ]) {
    git('cat-file', '-e', `${merged}:${path}`)
  }
  assert.match(
    git('show', `${merged}:src/main/runtime/rpc/server/pairing/pairing-parts.ts`),
    /pairingDataPath/
  )
  if (!existsSync(recipe)) {
    const changed = git(
      'diff',
      '--name-only',
      base,
      next,
      '--',
      'src/shared/remote-runtime/pairing',
      'src/shared/mobile-web-bundle/manifest-contract.ts',
      'src/main/runtime/orchestration/db/contract-constants.ts',
      'src/main/persistence/profile-state/database/profile-state-database-schema.ts',
      'src/main/native-chat/agent-session-journal/database/journal-domain-migrations.ts',
      'src/main/bots/items/bot-items-schema.ts',
      'src/main/runtime/rpc/server/pairing',
      'config/scripts/personal-edition'
    )
    assert.equal(changed, '', 'A protected protocol or schema changed. Review before publishing.')
  }
  console.log('Verified tree', merged)
  if (dry) {
    return
  }
  assert.equal(info(upstream).tag_name, target, 'A newer upstream release superseded this build')
  const commit = git(
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit-tree',
    merged,
    '-p',
    head,
    '-p',
    next,
    '-m',
    `chore: 自动同步 Orca ${target} 并保留豆包和托管功能`
  )
  git('push', 'origin', `${commit}:refs/heads/${branch}`)
  key('changed', 'true')
  key('sha', commit)
  console.log('Pushed approved integration', commit)
}
try {
  main()
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
