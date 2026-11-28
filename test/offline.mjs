/**
 * Offline harness for the host half: exercises the recycle bin and batch paths
 * against a fake DSH home, with no Cordis runtime and no Electron window.
 *
 * Run with the bundled node:
 *   $env:ELECTRON_RUN_AS_NODE=1; & 'D:\deepseek\DeepSeek Harness.exe' test\offline.mjs
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, internals } from '../lib/index.js'

let failures = 0

/**
 * @param {string} name
 * @param {() => Promise<void>|void} fn
 */
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.stack : String(error)}`)
  }
}

/**
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} what
 */
function equal(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/**
 * @param {unknown} value
 * @param {string} what
 */
function truthy(value, what) {
  if (!value) throw new Error(`${what}: expected a truthy value, got ${JSON.stringify(value)}`)
}

/** The projection cache the in-app panel reads its titles from. */
function projectionFor(sessionId, title, lastPromptAt) {
  return JSON.stringify({
    version: 1,
    record: {
      identity: { sessionId },
      rows: {
        title: { val: title },
        sessionListMetadata: { val: { lastPromptAt } },
      },
    },
  })
}

/**
 * Build a fake DSH home with `count` persisted Sessions.
 * @param count - how many Sessions to create.
 */
async function fixture(count = 1) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-manager-'))
  const root = join(home, 'sessions')
  const cwdDir = join(root, '--D-mulu--')
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  const sessions = []
  for (let index = 0; index < count; index += 1) {
    const sessionId = `session-0000000${index}-1111-2222-3333-444444444444`
    const dir = join(cwdDir, internals.encodeSegment(sessionId))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), `log-${index}`)
    await writeFile(join(cacheDir, `${sessionId}.json`), projectionFor(sessionId, `Session ${index}`, 1_700_000_000_000 + index))
    sessions.push({ sessionId, dir })
  }
  return { home, root, cwdDir, cacheDir, sessions, sessionId: sessions[0].sessionId, dir: sessions[0].dir }
}

/** A context stub: only the services the host half touches. */
function fakeContext({ backendRoot, running = [], live = [], registry } = {}) {
  const emitted = []
  const detached = []
  const attached = []
  const stopped = []
  const state = new Map()
  for (const id of new Set([...running, ...live])) state.set(id, { id, status: running.includes(id) ? 'running' : 'idle' })
  for (const [id, entry] of state) entry.entry = { id }
  const store = {
    get: (id) => state.get(id)?.entry,
    liveEntryFor: (session) => state.get(session.id)?.entry,
    detachEntered: (entry) => {
      detached.push(entry.id)
      state.delete(entry.id)
    },
  }
  const agents = {
    get: (id) => (state.get(id)?.status === 'running' ? { id, status: 'running' } : undefined),
  }
  const stubbed = registry ?? {
    global: { archivedSessionIds: [], pinnedSessionIds: [] },
    archiveSession: async (id, options) => {
      stopped.push([id, options?.stopActivity === true])
      const entry = state.get(id)
      if (entry === undefined) throw new Error('unknown session')
      entry.status = 'idle'
    },
    unpinSession: async () => {},
    unarchiveSession: async () => {},
    list: () => [],
  }
  const ctx = {
    emitted,
    detached,
    attached,
    stopped,
    logger: { warn: () => {} },
    emit: (name, ...args) => { emitted.push([name, ...args]) },
    get: (name) => {
      if (name === 'sessionPersistence' && backendRoot !== undefined) return { root: backendRoot }
      if (name === 'sessions' && state.size > 0) return store
      if (name === 'agents' && state.size > 0) return agents
      if (name === 'workspaceRegistry') return stubbed
      return undefined
    },
  }
  return ctx
}

/** A registry whose entity records `attachSession` calls. */
function registryWithEntity({ path: workspacePath = 'D:\\mulu', id: workspaceId = 'ws-1', sessionIds = [] } = {}) {
  const attached = []
  const entity = {
    record: { id: workspaceId, path: workspacePath },
    sessionIds,
    attachSession: async (sessionId) => { attached.push(sessionId) },
    detachSession: async () => {},
  }
  return {
    attached,
    registry: {
      global: { archivedSessionIds: [], pinnedSessionIds: [] },
      list: () => [entity],
      archiveSession: async () => {},
      unpinSession: async () => {},
      unarchiveSession: async () => {},
    },
  }
}

const fx = await fixture(1)
process.env.DSH_HOME = fx.home

await check('encodeSegment round-trips through decodeSegment', () => {
  for (const id of ['session-1', 'a/b', '..', 'x.y~z']) {
    equal(internals.decodeSegment(internals.encodeSegment(id)), id, id)
  }
})

await check('lists Sessions with the titles from the projection cache', async () => {
  const ctx = fakeContext({ backendRoot: fx.root })
  const sessions = await internals.listSessions(ctx)
  equal(sessions.length, 1, 'one Session')
  equal(sessions[0].sessionId, fx.sessionId, 'id')
  equal(sessions[0].title, 'Session 0', 'title')
  truthy(sessions[0].lastUsedAt >= 1_700_000_000_000, 'last used at least the prompt time')
})

await check('deleting moves the log and the cache into the recycle bin', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  const result = await internals.deleteSession(ctx, local.sessionId)
  equal(result.ok, true, 'ok')
  equal(existsSync(local.dir), false, 'log directory moved away')
  const entry = internals.trashEntryDir(local.sessionId)
  truthy(existsSync(join(entry, 'log', 'session.v4.jsonl.zstd')), 'log moved into the bin')
  const meta = JSON.parse(await readFile(join(entry, 'meta.json'), 'utf8'))
  equal(meta.sessionId, local.sessionId, 'meta id')
  equal(meta.title, 'Session 0', 'meta title')
  equal(meta.logDirectory, local.dir, 'meta original directory')
  equal(existsSync(join(entry, 'projection.json')), true, 'cache moved into the bin')
  equal(existsSync(join(local.cacheDir, `${local.sessionId}.json`)), false, 'cache gone from its old home')
  equal(ctx.emitted.filter(([name]) => name === 'api-session/removed').length, 1, 'removed event emitted')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the purge mode deletes without leaving a bin entry', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  // Seed an older bin entry for the same id: "delete forever" must clear it too.
  await mkdir(internals.trashEntryDir(local.sessionId), { recursive: true })
  const result = await internals.deleteSession(ctx, local.sessionId, { mode: 'purge' })
  equal(result.ok, true, 'ok')
  equal(result.value.permanent, true, 'reported as permanent')
  equal(existsSync(local.dir), false, 'log directory gone')
  equal(existsSync(join(local.cacheDir, `${local.sessionId}.json`)), false, 'cache gone')
  equal(existsSync(internals.trashEntryDir(local.sessionId)), false, 'old bin entry gone')
  equal((await internals.listTrash()).length, 0, 'bin has nothing to restore')
  equal(ctx.emitted.filter(([name]) => name === 'api-session/removed').length, 1, 'removed event emitted')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the recycle bin lists entries with size and deletion time', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  await internals.deleteSession(ctx, local.sessionId)
  const bin = await internals.listTrash()
  equal(bin.length, 1, 'one entry')
  equal(bin[0].sessionId, local.sessionId, 'id')
  equal(bin[0].title, 'Session 0', 'title')
  truthy(bin[0].sizeBytes > 0, 'size counted')
  truthy(typeof bin[0].deletedAt === 'number', 'deletion time')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('restoring puts the log and the cache back and re-attaches the Session', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const { registry, attached } = registryWithEntity({ path: 'D:\\mulu' })
  const ctx = fakeContext({ backendRoot: local.root, registry })
  await internals.deleteSession(ctx, local.sessionId)
  const result = await internals.restoreSession(ctx, local.sessionId)
  equal(result.ok, true, 'ok')
  equal(existsSync(join(local.dir, 'session.v4.jsonl.zstd')), true, 'log restored')
  equal(existsSync(join(local.cacheDir, `${local.sessionId}.json`)), true, 'cache restored')
  equal(existsSync(internals.trashEntryDir(local.sessionId)), false, 'bin entry consumed')
  equal(attached.length, 1, 'attachSession called')
  equal(attached[0], local.sessionId, 'attached id')
  const bin = await internals.listTrash()
  equal(bin.length, 0, 'bin empty')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('refuses to restore over an occupied location', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  await internals.deleteSession(ctx, local.sessionId)
  await mkdir(local.dir, { recursive: true })
  const result = await internals.restoreSession(ctx, local.sessionId)
  equal(result.ok, false, 'ok')
  equal(result.code, 'session-exists', 'code')
  equal(existsSync(join(internals.trashEntryDir(local.sessionId), 'meta.json')), true, 'bin entry kept')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('purging one entry destroys it, and a second purge reports not-found', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  await internals.deleteSession(ctx, local.sessionId)
  const first = await internals.purgeSession(local.sessionId)
  equal(first.ok, true, 'first purge')
  equal(existsSync(internals.trashEntryDir(local.sessionId)), false, 'entry gone')
  const second = await internals.purgeSession(local.sessionId)
  equal(second.ok, false, 'second purge')
  equal(second.code, 'trash-not-found', 'code')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('emptying the recycle bin purges every entry', async () => {
  const local = await fixture(3)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  for (const session of local.sessions) await internals.deleteSession(ctx, session.sessionId)
  equal((await internals.listTrash()).length, 3, 'three entries')
  const result = await internals.emptyTrash()
  equal(result.value.purged, 3, 'purged count')
  equal((await internals.listTrash()).length, 0, 'bin empty')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('batch delete reports per-id failures without stopping the rest', async () => {
  const local = await fixture(2)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  const ids = [local.sessions[0].sessionId, 'session-missing', local.sessions[1].sessionId]
  const result = await internals.deleteBatch(ctx, ids)
  equal(result.deleted.length, 2, 'deleted count')
  equal(result.failed.length, 1, 'failed count')
  equal(result.failed[0].sessionId, 'session-missing', 'failed id')
  equal(result.failed[0].code, 'session-not-found', 'failed code')
  equal((await internals.listTrash()).length, 2, 'two entries in the bin')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('batch restore brings every id back and reports the ones it cannot', async () => {
  const local = await fixture(3)
  process.env.DSH_HOME = local.home
  const { registry, attached } = registryWithEntity({ path: local.projectPath })
  const ctx = fakeContext({ backendRoot: local.root, registry })
  for (const session of local.sessions) await internals.deleteSession(ctx, session.sessionId)
  const ids = [local.sessions[0].sessionId, 'session-never-there', local.sessions[2].sessionId]
  const result = await internals.restoreBatch(ctx, ids)
  equal(result.restored.length, 2, 'restored count')
  equal(result.failed.length, 1, 'failed count')
  equal(result.failed[0].code, 'trash-not-found', 'failed code')
  equal((await internals.listTrash()).length, 1, 'the middle entry stays in the bin')
  equal(attached.length, 2, 'both restored ids re-attached')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('batch purge destroys every named entry and keeps the rest', async () => {
  const local = await fixture(3)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  for (const session of local.sessions) await internals.deleteSession(ctx, session.sessionId)
  const ids = [local.sessions[0].sessionId, 'session-never-there']
  const result = await internals.purgeBatch(ids)
  equal(result.purged, 1, 'purged count')
  equal(result.failed.length, 1, 'failed count')
  equal(result.failed[0].sessionId, 'session-never-there', 'failed id')
  equal((await internals.listTrash()).length, 2, 'untouched entries stay')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the batch routes accept restore and purge actions', async () => {
  const local = await fixture(2)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root, registry: registryWithEntity(local) })
  for (const session of local.sessions) await internals.deleteSession(ctx, session.sessionId)
  const purge = await internals.dispatch(ctx, 'purge-batch', { sessionIds: [local.sessions[0].sessionId] })
  equal(purge.status, 200, 'purge-batch status')
  equal(purge.payload.value.purged, 1, 'purge-batch purged')
  const restore = await internals.dispatch(ctx, 'restore-batch', { sessionIds: [local.sessions[1].sessionId] })
  equal(restore.status, 200, 'restore-batch status')
  equal(restore.payload.value.restored.length, 1, 'restore-batch restored')
  const bad = await internals.dispatch(ctx, 'purge-batch', { sessionIds: [] })
  equal(bad.status, 400, 'an empty batch is rejected')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('stops a running Session, releases it, then moves it to the bin', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root, running: [local.sessionId] })
  const result = await internals.deleteSession(ctx, local.sessionId)
  equal(result.ok, true, 'ok')
  equal(ctx.stopped.length, 1, 'archive-with-stop called once')
  equal(ctx.stopped[0][1], true, 'stopActivity requested')
  equal(ctx.detached.length, 1, 'live entry released')
  equal(result.value.stoppedActivity, true, 'stopped flag')
  equal(result.value.releasedLiveSession, true, 'released flag')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('refuses when the running Session will not stop', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  internals.setStopTimeout(150)
  const ctx = fakeContext({
    backendRoot: local.root,
    running: [local.sessionId],
    registry: {
      global: { archivedSessionIds: [], pinnedSessionIds: [] },
      archiveSession: async () => {},
      unpinSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [],
    },
  })
  const result = await internals.deleteSession(ctx, local.sessionId)
  equal(result.ok, false, 'ok')
  equal(result.code, 'session-busy', 'code')
  equal(existsSync(local.dir), true, 'log directory still present')
  equal((await internals.listTrash()).length, 0, 'nothing in the bin')
  internals.setStopTimeout(5000)
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('unknown ids report not-found before touching anything', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root, running: ['session-nope'] })
  const result = await internals.deleteSession(ctx, 'session-nope')
  equal(result.ok, false, 'ok')
  equal(result.code, 'session-not-found', 'code')
  equal(ctx.stopped.length, 0, 'no stop attempted')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the route dispatches list, then rejects unknown actions', async () => {
  const registered = []
  const ctx = {
    ...fakeContext({ backendRoot: fx.root }),
    webServer: {
      register: (route) => { registered.push(route); return () => {} },
    },
    effect: (body) => { body(); return () => {} },
  }
  apply(ctx)
  equal(registered.length, 1, 'one route')
  equal(registered[0].kind, 'prefix', 'prefix route')
  equal(registered[0].path, '/dsh-session-delete', 'route path')
  const list = await internals.dispatch(ctx, 'list', {})
  equal(list.status, 200, 'list status')
  equal(list.payload.ok, true, 'list ok')
  equal(list.payload.value.sessions.length, 1, 'one Session listed')
  equal(list.payload.value.trash.length, 0, 'bin empty')
  const unknown = await internals.dispatch(ctx, 'nope', {})
  equal(unknown.payload.ok, false, 'unknown action')
  equal(unknown.status, 404, 'status')
})

await check('two deletions racing on one id never lose the log', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  // The lock serialises them; the loser sees the settled state (already in the
  // bin, or not on disk) instead of wiping the winner's move.
  const [first, second] = await Promise.all([
    internals.deleteSession(ctx, local.sessionId),
    internals.deleteSession(ctx, local.sessionId),
  ])
  equal(first.ok, true, 'first ok')
  equal(second.ok, true, 'second ok (already trashed)')
  equal(second.value.alreadyTrashed, true, 'second reports no work')
  const log = join(internals.trashEntryDir(local.sessionId), 'log', 'session.v4.jsonl.zstd')
  equal(await readFile(log, 'utf8'), 'log-0', 'the log survived exactly once')
  const bin = await readdir(internals.trashRoot())
  equal(bin.filter((name) => !name.startsWith('.')).length, 1, 'one bin entry')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('a tampered bin record cannot move a log outside the sessions tree', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  await internals.deleteSession(ctx, local.sessionId)
  const entry = internals.trashEntryDir(local.sessionId)
  const meta = JSON.parse(await readFile(join(entry, 'meta.json'), 'utf8'))
  const elsewhere = join(local.home, 'outside')
  meta.logDirectory = elsewhere
  await writeFile(join(entry, 'meta.json'), JSON.stringify(meta), 'utf8')
  const restored = await internals.restoreSession(ctx, local.sessionId)
  equal(restored.ok, false, 'restore refused')
  equal(restored.code, 'trash-record-incomplete', 'code')
  equal(existsSync(elsewhere), false, 'nothing written outside')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('an unfinished bin record is hidden and cannot be restored', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const entry = internals.trashEntryDir(local.sessionId)
  await mkdir(entry, { recursive: true })
  await writeFile(join(entry, 'meta.json'), JSON.stringify({
    version: 2,
    state: 'pending',
    sessionId: local.sessionId,
    root: local.root,
    projectDir: '--D-mulu--',
    logDirectory: local.dir,
  }), 'utf8')
  const listed = await internals.listTrash()
  equal(listed.length, 0, 'pending entry is not listed')
  const restored = await internals.restoreSession(fakeContext({ backendRoot: local.root }), local.sessionId)
  equal(restored.code, 'trash-record-incomplete', 'restore refused')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('restoring an already-restored entry finishes the job instead of failing', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const ctx = fakeContext({ backendRoot: local.root })
  await internals.deleteSession(ctx, local.sessionId)
  const entry = internals.trashEntryDir(local.sessionId)
  // Simulate a crash between "log moved back" and "entry dropped".
  await mkdir(local.dir, { recursive: true })
  await writeFile(join(local.dir, 'session.v4.jsonl.zstd'), 'log-0')
  await rm(join(entry, 'log'), { recursive: true, force: true })
  const restored = await internals.restoreSession(ctx, local.sessionId)
  equal(restored.ok, true, 'restore reports success')
  equal(restored.value.alreadyRestored, true, 'flagged')
  equal(existsSync(entry), false, 'stale entry dropped')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the route fails closed when the connection guard is missing', async () => {
  const local = await fixture(1)
  process.env.DSH_HOME = local.home
  const registered = []
  const ctx = {
    ...fakeContext({ backendRoot: local.root }),
    webServer: { register: (route) => { registered.push(route); return () => {} } },
    effect: (body) => { body(); return () => {} },
  }
  apply(ctx)
  const respond = async (request) => {
    let status
    let body = ''
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead: (code) => { status = code },
      end: (chunk) => { body = chunk ?? ''; res.writableEnded = true },
    }
    await registered[0].handler(request, res)
    return { status, body: body === '' ? undefined : JSON.parse(body) }
  }
  const request = (overrides = {}) => ({
    method: 'POST',
    url: '/dsh-session-delete/list',
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
    ...overrides,
  })
  const unguarded = await respond(request())
  equal(unguarded.status, 403, 'no connection service means no access')
  equal(unguarded.body.error.code, 'forbidden', 'code')

  ctx.get = ((original) => (name) => (name === 'connection'
    ? { requestRejection: () => ({ code: 'unauthorized' }) }
    : original(name)))(ctx.get)
  const rejected = await respond(request())
  equal(rejected.status, 403, 'guard rejection')

  ctx.get = ((original) => (name) => (name === 'connection' ? { requestRejection: () => undefined } : original(name)))(ctx.get)
  const allowed = await respond(request())
  equal(allowed.status, 200, 'accepted request')
  equal(allowed.body.value.sessions.length, 1, 'list answered')

  const malformed = await respond(request({ async *[Symbol.asyncIterator]() { yield Buffer.from('{') } }))
  equal(malformed.status, 400, 'malformed JSON is a client error, not a 500')
  equal(malformed.body.error.code, 'bad-request', 'code')
  await rm(local.home, { recursive: true, force: true })
  process.env.DSH_HOME = fx.home
})

await check('the manifest declares the client half and the host entry', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  equal(manifest.name, 'dsh-session-manager', 'name')
  equal(manifest.main, 'lib/index.js', 'main')
  equal(manifest.exports?.['./client'], './lib/client.js', 'client export')
  equal(manifest.dsh?.client?.platform, 'web', 'client platform')
  equal(manifest.dsh?.manifestVersion, 1, 'manifest version')
})

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall offline checks passed')
}
