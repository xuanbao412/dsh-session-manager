/**
 * dsh-session-manager — host half.
 *
 * DSH can archive a Session but never delete one: the persistence seam has no
 * deletion API (`dsh-session-persistence-jsonl`: "Nothing deletes session files
 * — logs accumulate under root until removed externally"), the Workspace
 * registry only tracks `archivedSessionIds` / `pinnedSessionIds`, and the
 * projection cache has no eviction surface.
 *
 * This plugin adds three capabilities, all behind one authenticated prefix
 * route so the client half never needs a second mount point:
 *
 *   - `delete` / `delete-batch` move a Session into a **recycle bin** instead of
 *     destroying it, so a mis-click is recoverable;
 *   - `restore` / `restore-batch` / `purge` / `purge-batch` / `empty-trash`
 *     manage that bin;
 *   - `list` reports the Sessions on disk (title, recency, workspace) so the
 *     panel can offer batch selection.
 *
 * What one deletion does:
 *   1. finds the Session on disk first, so a deletion never disturbs a Session
 *      that is not there;
 *   2. quiesces it: the Workspace registry's archive-with-stop seam stops the
 *      turn, subagent descendants, owned jobs and schedules (`stopActivity`),
 *      and the in-memory store entry is then released, which detaches the
 *      persistence hooks so a later flush cannot recreate the log;
 *   3. drops the id from the Workspace registry (unpin / unarchive / detach);
 *   4. moves the Session-owned log directory into the recycle bin;
 *   5. moves the projection-cache record there too;
 *   6. emits `api-session/removed` so every connected client drops the row.
 *
 * The recycle bin lives at `<DSH_HOME>/storages/session_trash/<id>/` and holds
 * `meta.json`, `log/` and (optionally) `projection.json`. Purging an entry is
 * the only step that destroys data.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** Prefix the client half posts to; the pair must stay in sync. */
export const ROUTE_PREFIX = '/dsh-session-delete'

/** Refuse bodies larger than this: the largest field is a list of Session ids. */
const MAX_BODY_BYTES = 256 * 1024

/** A batch may not exceed this many ids in one request. */
const MAX_BATCH = 500

/**
 * Session ids are unvalidated branded strings in DSH, but the ones this route
 * accepts may become a path segment, so stay strict: no separators, no `..`,
 * no NUL, no drive letters.
 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

/** `webServer` is required; every other service is read defensively. */
export const inject = ['webServer']

/**
 * One in-flight operation per Session id / trash entry.
 *
 * Two deletions racing on the same id used to interleave their moves: the second
 * one wiped the bin entry the first had just filled and then failed with ENOENT,
 * so a 200 response sat next to a destroyed log. Every mutation funnels through
 * here, which makes the second caller wait and then see the settled state
 * (`session-not-found` or `trash-not-found`), never a half-moved directory.
 */
const inFlight = new Map()

/**
 * Run `body` with exclusive access to `key`.
 * @param key - the Session id (or trash entry name) being mutated.
 * @param body - the operation.
 * @returns whatever `body` resolves to.
 */
async function withLock(key, body) {
  const previous = inFlight.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const queued = previous.then(() => gate)
  inFlight.set(key, queued)
  try {
    await previous
    return await body()
  } finally {
    release()
    // Only the last holder clears the slot; a later caller owns the map entry.
    if (inFlight.get(key) === queued) inFlight.delete(key)
  }
}

/**
 * The DSH home directory: `<DSH_HOME>` when the runtime exports it, else
 * `~/.dsh` (the packaged default).
 * @returns absolute home directory path.
 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/**
 * Mirror of the persistence backend's `encodeSegment`: an injective escape of
 * any JS string into one safe path segment (`~XXXX` for unsafe code units).
 * @param raw - the Session id.
 * @returns the escaped single path segment.
 */
export function encodeSegment(raw) {
  if (raw.length === 0) return '~'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * Inverse of {@link encodeSegment}: recover the id from a directory name.
 * @param segment - one path segment produced by the persistence backend.
 * @returns the decoded string.
 */
export function decodeSegment(segment) {
  if (segment === '~') return ''
  if (segment === '~002E') return '.'
  if (segment === '~002E~002E') return '..'
  let out = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (ch !== '~') {
      out += ch
      continue
    }
    const hex = segment.slice(i + 1, i + 5)
    if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
      out += String.fromCharCode(Number.parseInt(hex, 16))
      i += 4
    } else {
      out += ch
    }
  }
  return out
}

/**
 * Whether a path exists.
 * @param path - candidate path.
 * @returns true when `stat` succeeds.
 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether a path is an existing directory.
 * @param path - candidate path.
 * @returns true when `stat` succeeds and reports a directory.
 */
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Read a service without letting a throwing registry break the route.
 * @param ctx - the plugin context.
 * @param name - the service name.
 * @returns the service, or undefined.
 */
function service(ctx, name) {
  try {
    return ctx.get(name) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * The persistence root: the backend exposes it as an absolute path on the
 * mounted service (`this.root`), so read it there and fall back to the packaged
 * `<DSH_HOME>/sessions` layout when the service is not mounted.
 * @param ctx - the plugin context.
 * @returns the absolute session-log root.
 */
function sessionsRoot(ctx) {
  const backend = service(ctx, 'sessionPersistence')
  const root = backend === undefined || backend === null ? undefined : backend.root
  if (typeof root === 'string' && root.trim() !== '') return root
  return join(dshHome(), 'sessions')
}

/**
 * Directory holding the projection-cache records.
 * @returns the absolute directory.
 */
function projectionCacheRoot() {
  return join(dshHome(), 'storages', 'session_projcache', 'sessions')
}

/**
 * Root of the recycle bin.
 * @returns the absolute directory.
 */
function trashRoot() {
  return join(dshHome(), 'storages', 'session_trash')
}

/**
 * Directory of one recycle-bin entry.
 * @param sessionId - the Session id.
 * @returns the absolute directory.
 */
function trashEntryDir(sessionId) {
  return join(trashRoot(), encodeSegment(sessionId))
}

/**
 * Candidate projection-cache records for one Session (the store keys records by
 * Session id).
 * @param sessionId - the Session id.
 * @returns absolute file paths that may exist.
 */
function projectionCacheFiles(sessionId) {
  const sessions = projectionCacheRoot()
  const escaped = join(sessions, `${encodeSegment(sessionId)}.json`)
  const raw = join(sessions, `${sessionId}.json`)
  return escaped === raw ? [escaped] : [escaped, raw]
}

/**
 * Locate the Session-owned log directory. The layout is
 * `<root>/--<normalized-cwd>--/<encoded-id>/`, so the id is searched under
 * every project directory rather than assuming one cwd.
 * @param root - the persistence root.
 * @param sessionId - the Session id.
 * @returns the absolute directory, or undefined when no project holds it.
 */
async function findSessionDirectory(root, sessionId) {
  const segment = encodeSegment(sessionId)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, segment)
    if (await isDirectory(candidate)) return candidate
  }
  return undefined
}

/**
 * The display title and recency the GUI shows for a Session, read from the
 * projection-cache record (`rows.title` / `rows.sessionListMetadata`). Missing
 * or unreadable caches simply report no title.
 * @param sessionId - the Session id.
 * @returns `{ title, lastPromptAt }`, either field possibly undefined.
 */
async function readSessionFacts(sessionId) {
  for (const file of projectionCacheFiles(sessionId)) {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch {
      continue
    }
    try {
      const parsed = JSON.parse(raw)
      const rows = parsed?.record?.rows ?? {}
      const title = rows.title?.val
      const lastPromptAt = rows.sessionListMetadata?.val?.lastPromptAt
      return {
        title: typeof title === 'string' && title.trim() !== '' ? title : undefined,
        lastPromptAt: typeof lastPromptAt === 'number' ? lastPromptAt : undefined,
      }
    } catch {
      // A torn cache is not worth failing a listing over.
    }
  }
  return {}
}

/**
 * Every Session the install knows about on disk, with the facts a management
 * panel needs. Sessions are discovered from the persistence root, so a row is
 * listed exactly when its log exists.
 * @param ctx - the plugin context.
 * @returns the Session summaries, most recent first.
 */
async function listSessions(ctx) {
  const root = sessionsRoot(ctx)
  const registry = service(ctx, 'workspaceRegistry')
  const archived = new Set(registry?.global?.archivedSessionIds ?? [])
  const pinned = new Set(registry?.global?.pinnedSessionIds ?? [])
  const ownerOf = new Map()
  let projects = []
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    projects = []
  }
  if (registry !== undefined && typeof registry.list === 'function') {
    try {
      for (const entity of registry.list() ?? []) {
        const path = entity?.record?.path ?? entity?.path
        const id = entity?.record?.id ?? entity?.id
        for (const sessionId of entity?.sessionIds ?? []) {
          ownerOf.set(sessionId, { workspaceId: id, workspacePath: path })
        }
      }
    } catch {
      // Ownership is decoration; keep listing.
    }
  }
  const sessions = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = join(root, project.name)
    let children = []
    try {
      children = await readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory()) continue
      const directory = join(projectDir, child.name)
      let info
      try {
        info = await stat(directory)
      } catch {
        continue
      }
      const sessionId = decodeSegment(child.name)
      const facts = await readSessionFacts(sessionId)
      const owner = ownerOf.get(sessionId)
      sessions.push({
        sessionId,
        directory,
        title: facts.title,
        lastUsedAt: Math.max(info.mtimeMs, facts.lastPromptAt ?? 0),
        workspaceId: owner?.workspaceId,
        workspacePath: owner?.workspacePath,
        archived: archived.has(sessionId),
        pinned: pinned.has(sessionId),
        running: isRunning(ctx, sessionId),
      })
    }
  }
  sessions.sort((left, right) => right.lastUsedAt - left.lastUsedAt)
  return sessions
}

/**
 * Read every recycle-bin entry.
 * @returns the entries, most recently deleted first.
 */
async function listTrash() {
  const root = trashRoot()
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const items = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // `.previous-*` is a deletion's scratch copy and never a listed entry.
    if (entry.name.startsWith('.')) continue
    const directory = join(root, entry.name)
    let meta
    try {
      meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8'))
    } catch {
      continue
    }
    // A `pending` record means the move never finished: the log is not in it.
    if (meta.state === 'pending') continue
    items.push({
      sessionId: meta.sessionId ?? decodeSegment(entry.name),
      title: typeof meta.title === 'string' ? meta.title : undefined,
      deletedAt: typeof meta.deletedAt === 'number' ? meta.deletedAt : undefined,
      lastUsedAt: typeof meta.lastUsedAt === 'number' ? meta.lastUsedAt : undefined,
      workspacePath: meta.workspacePath,
      sizeBytes: await directorySize(directory),
    })
  }
  items.sort((left, right) => (right.deletedAt ?? 0) - (left.deletedAt ?? 0))
  return items
}

/**
 * Recursive size of a directory tree, for the recycle-bin listing.
 * @param directory - the directory to measure.
 * @returns the sum of file sizes in bytes.
 */
async function directorySize(directory) {
  let total = 0
  let entries = []
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) total += await directorySize(path)
    else {
      try {
        total += (await stat(path)).size
      } catch {
        // A file that vanished mid-walk contributes nothing.
      }
    }
  }
  return total
}

/**
 * Move a file or directory, falling back to copy-then-delete when the two paths
 * sit on different volumes (a recycle bin on another drive).
 * @param from - source path.
 * @param to - destination path.
 */
async function movePath(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    await copyRecursive(from, to)
    await rm(from, { recursive: true, force: true })
  }
}

/**
 * Copy a file or directory tree (the `EXDEV` fallback of {@link movePath}).
 * @param from - source path.
 * @param to - destination path.
 */
async function copyRecursive(from, to) {
  const info = await stat(from)
  if (!info.isDirectory()) {
    const { copyFile } = await import('node:fs/promises')
    await mkdir(dirname(to), { recursive: true })
    await copyFile(from, to)
    return
  }
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    await copyRecursive(join(from, entry.name), join(to, entry.name))
  }
}

/**
 * The Agent owning the Session, when one is mounted.
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 * @returns the Agent, or undefined.
 */
function agentFor(ctx, sessionId) {
  try {
    return service(ctx, 'agents')?.get?.(sessionId)
  } catch {
    return undefined
  }
}

/**
 * Whether the Session still runs a turn.
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 * @returns true while an Agent reports `running`.
 */
function isRunning(ctx, sessionId) {
  const agent = agentFor(ctx, sessionId)
  return agent !== undefined && agent !== null && agent.status === 'running'
}

/** How long a stop request may take to settle before the deletion gives up. */
const DEFAULT_STOP_TIMEOUT_MS = 5000

/** Overridable only so the offline test does not have to wait the real delay. */
let stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS

/** Poll interval while waiting for a stopped turn to settle. */
const STOP_POLL_MS = 100

/**
 * Wait for a stopped turn to settle.
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 * @returns true when the Session is no longer running (or had no Agent).
 */
async function waitUntilIdle(ctx, sessionId) {
  const deadline = Date.now() + stopTimeoutMs
  for (;;) {
    if (!isRunning(ctx, sessionId)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
  }
}

/**
 * Take a Session out of the running world so its files can go away.
 *
 * The shipped stop path is the Workspace registry's archive-with-stop seam: the
 * durable archive set makes the archive admission gate reject every later wake,
 * and the `workspace/session-stop` providers ask the turn, job, subagent and
 * schedule owners to stop their work. The registry is left archived here;
 * {@link detachFromRegistry} removes the leftover archive entry.
 *
 * Releasing the in-memory entry afterwards detaches the persistence
 * publication hooks, so a shutdown flush cannot recreate the log directory that
 * is about to be moved away.
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 * @returns what was done and whether the Session is still running.
 */
async function quiesceSession(ctx, sessionId) {
  const store = service(ctx, 'sessions')
  const outcome = { live: false, running: false, stopped: false, released: false, stillRunning: false }
  try {
    outcome.live = store?.get?.(sessionId) !== undefined
  } catch {
    outcome.live = false
  }
  outcome.running = isRunning(ctx, sessionId)
  if (!outcome.live && !outcome.running) return outcome

  if (outcome.running) {
    try {
      const registry = service(ctx, 'workspaceRegistry')
      if (typeof registry?.archiveSession === 'function') {
        await registry.archiveSession(sessionId, { stopActivity: true })
        outcome.stopped = true
      }
    } catch {
      // An unarchivable id is not fatal: the wait below decides.
    }
    outcome.stillRunning = !(await waitUntilIdle(ctx, sessionId))
  }

  try {
    const session = store?.get?.(sessionId)
    if (session !== undefined && session !== null
      && typeof store.liveEntryFor === 'function' && typeof store.detachEntered === 'function') {
      store.detachEntered(store.liveEntryFor(session))
      outcome.released = true
    }
  } catch {
    // A store that refuses the release leaves a stale entry; the files are still
    // what the user asked to delete.
  }
  return outcome
}

/**
 * Drop the id from the Workspace registry: the archive set, the pin set, and
 * every workspace's accounting slot. Each step is independent and best-effort.
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 */
async function detachFromRegistry(ctx, sessionId) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null) return
  for (const method of ['unpinSession', 'unarchiveSession']) {
    try {
      await registry[method]?.(sessionId)
    } catch {
      // Registry bookkeeping is not worth failing a deletion over.
    }
  }
  let entities = []
  try {
    entities = registry.list?.() ?? []
  } catch {
    entities = []
  }
  for (const entity of entities) {
    try {
      await entity.detachSession?.(sessionId)
    } catch {
      // Ditto: the accounting slot self-prunes once the log is gone.
    }
  }
}

/**
 * Put a restored id back into the Workspace that owned it, so the row lands in
 * its old group instead of Ungrouped.
 * @param ctx - the plugin context.
 * @param meta - the recycle-bin record.
 */
async function attachToRegistry(ctx, meta) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return
  let entities = []
  try {
    entities = registry.list() ?? []
  } catch {
    return
  }
  const pathOf = (candidate) => candidate?.record?.path ?? candidate?.path
  let entity = entities.find((candidate) => {
    const id = candidate?.record?.id ?? candidate?.id
    if (meta.workspaceId !== undefined && id === meta.workspaceId) return true
    return meta.workspacePath !== undefined && pathOf(candidate) === meta.workspacePath
  })
  if (entity === undefined && typeof meta.projectDir === 'string' && meta.projectDir !== '') {
    // Fall back to the log's project directory (`--<normalized-cwd>--`): it is a
    // lossless-enough hint that the Workspace which owned the Session is the one
    // whose path normalizes to the same directory name.
    entity = entities.find((candidate) => {
      const path = pathOf(candidate)
      return typeof path === 'string' && projectDirectoryName(path) === meta.projectDir
    })
  }
  if (entity === undefined) return
  try {
    await entity.attachSession?.(meta.sessionId)
  } catch {
    // The restored files are what matters; accounting self-heals on next start.
  }
}

/**
 * The persistence directory name a Workspace path maps to, mirroring the log
 * writer's `projectKey`: separators collapse to one dash, leading dashes are
 * dropped, and other unsafe characters escape as `~XXXX`. `D:\mulu` becomes
 * `--D-mulu--`.
 * @param path - an absolute Workspace path.
 * @returns the project directory name.
 */
export function projectDirectoryName(path) {
  const raw = String(path)
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const trimmed = readable.replace(/^-+/, '') || 'root'
  return `--${trimmed.slice(0, 251)}--`
}

/**
 * Move one Session into the recycle bin.
 * @param ctx - the plugin context.
 * @param sessionId - the validated Session id.
 * @returns a result object.
 */
async function deleteSession(ctx, sessionId, options = {}) {
  const mode = options.mode === 'purge' ? 'purge' : 'trash'
  return withLock(sessionId, () => deleteSessionLocked(ctx, sessionId, mode))
}

/**
 * The body of {@link deleteSession}, already holding the Session's lock.
 * @param ctx - the plugin context.
 * @param sessionId - the validated Session id.
 * @param mode - `trash` or `purge`.
 * @returns a result object.
 */
async function deleteSessionLocked(ctx, sessionId, mode) {
  const root = sessionsRoot(ctx)
  const directory = await findSessionDirectory(root, sessionId)
  if (directory === undefined) {
    // Nothing on disk: the id is not a Session this install knows about. Checked
    // before stopping anything so a wrong id never disturbs a live Session.
    const entry = trashEntryDir(sessionId)
    if (mode === 'trash' && (await exists(join(entry, 'log')))) {
      // A batch retried after a partial success: the copy in the bin is the one
      // the caller asked for, so this is success, not "not found".
      return {
        ok: true,
        status: 200,
        value: { sessionId, trashDirectory: entry, alreadyTrashed: true, stoppedActivity: false, releasedLiveSession: false },
      }
    }
    return {
      ok: false,
      status: 404,
      code: 'session-not-found',
      message: '找不到该会话的日志目录，可能已经被删除。',
      messageEn: 'The session log directory does not exist; it may already be gone.',
    }
  }
  const facts = await readSessionFacts(sessionId)
  const quiet = await quiesceSession(ctx, sessionId)
  if (quiet.stillRunning) {
    return {
      ok: false,
      status: 409,
      code: 'session-busy',
      message: '该会话仍在运行，停止超时，已取消删除。请等它结束后再试。',
      messageEn: 'The session is still running and did not stop in time; nothing was deleted. Retry once it settles.',
    }
  }
  if (mode === 'purge') {
    // Permanent removal: skip the bin entirely. Any older bin entry for the same
    // id goes too, so "delete forever" never leaves a recoverable copy behind.
    // File work first, accounting last: a failure here leaves the record intact
    // rather than a Session that is on disk but ungrouped.
    await rm(directory, { recursive: true, force: true })
    for (const file of projectionCacheFiles(sessionId)) {
      await rm(file, { recursive: true, force: true })
    }
    await rm(trashEntryDir(sessionId), { recursive: true, force: true })
    await detachFromRegistry(ctx, sessionId)
    try {
      ctx.emit?.('api-session/removed', sessionId)
    } catch {
      // The event is advisory.
    }
    return {
      ok: true,
      status: 200,
      value: { sessionId, permanent: true, stoppedActivity: quiet.stopped, releasedLiveSession: quiet.released },
    }
  }
  const entry = trashEntryDir(sessionId)
  const owner = (await trashedOwner(ctx, sessionId)) ?? {}
  const meta = {
    version: 2,
    state: 'pending',
    sessionId,
    root,
    title: facts.title,
    lastUsedAt: facts.lastPromptAt,
    deletedAt: Date.now(),
    logDirectory: directory,
    projectDir: basename(dirname(directory)),
    workspaceId: owner.workspaceId,
    workspacePath: owner.workspacePath,
    projectionFile: undefined,
    stoppedActivity: quiet.stopped,
    releasedLiveSession: quiet.released,
  }
  // An older bin entry moves aside instead of being deleted: if this deletion
  // fails halfway, the previous recoverable copy comes back.
  const previous = (await exists(entry)) ? join(trashRoot(), `.previous-${encodeSegment(sessionId)}-${Date.now()}`) : undefined
  if (previous !== undefined) await movePath(entry, previous)
  try {
    await mkdir(entry, { recursive: true })
    // The record lands first: a crash between here and the move leaves a
    // `pending` entry the listing hides, never a log with no record.
    await writeFile(join(entry, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
    await movePath(directory, join(entry, 'log'))
    for (const file of projectionCacheFiles(sessionId)) {
      if (meta.projectionFile !== undefined) break
      if (!(await exists(file))) continue
      try {
        await movePath(file, join(entry, 'projection.json'))
        meta.projectionFile = basename(file)
      } catch {
        // A cache record is a rebuildable checkpoint: ignore failures.
      }
    }
    meta.state = 'ready'
    await writeFile(join(entry, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  } catch (error) {
    // Put the log back where it came from, then restore the previous bin entry.
    try {
      const moved = join(entry, 'log')
      if ((await exists(moved)) && !(await exists(directory))) await movePath(moved, directory)
    } catch {
      // Nothing more can be done; keep the original error.
    }
    await rm(entry, { recursive: true, force: true }).catch(() => {})
    if (previous !== undefined) {
      try {
        await movePath(previous, entry)
      } catch {
        // The previous copy stays under its temporary name rather than vanishing.
      }
    }
    throw error
  }
  if (previous !== undefined) await rm(previous, { recursive: true, force: true }).catch(() => {})
  // Accounting last: the files are the thing that matters, and a registry that
  // still lists a deleted id self-prunes once the log is gone.
  await detachFromRegistry(ctx, sessionId)
  // Tell every connected client to drop the row now; a full list refresh would
  // also omit it, this just avoids waiting for one.
  try {
    ctx.emit?.('api-session/removed', sessionId)
  } catch {
    // The event is advisory.
  }
  return {
    ok: true,
    status: 200,
    value: { sessionId, trashDirectory: entry, stoppedActivity: quiet.stopped, releasedLiveSession: quiet.released },
  }
}

/**
 * The Workspace that owned a Session, looked up before the accounting slot is
 * dropped (the recycle-bin record needs it for a later restore).
 * @param ctx - the plugin context.
 * @param sessionId - the Session id.
 * @returns `{ workspaceId, workspacePath }`, either possibly undefined.
 */
async function trashedOwner(ctx, sessionId) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return {}
  let entities = []
  try {
    entities = registry.list() ?? []
  } catch {
    return {}
  }
  for (const entity of entities) {
    let ids = []
    try {
      ids = entity?.sessionIds ?? []
    } catch {
      ids = []
    }
    if (!ids.includes(sessionId)) continue
    return { workspaceId: entity?.record?.id ?? entity?.id, workspacePath: entity?.record?.path ?? entity?.path }
  }
  return {}
}

/**
 * Delete a batch of Sessions sequentially. A failure on one id never stops the
 * rest; each result is reported.
 * @param ctx - the plugin context.
 * @param sessionIds - validated Session ids.
 * @returns `{ deleted, failed }` with one entry per input id.
 */
async function deleteBatch(ctx, sessionIds) {
  const deleted = []
  const failed = []
  for (const sessionId of sessionIds) {
    try {
      const result = await deleteSession(ctx, sessionId)
      if (result.ok) deleted.push({ sessionId, ...result.value })
      else failed.push({ sessionId, code: result.code, message: result.message, messageEn: result.messageEn })
    } catch (error) {
      failed.push({ sessionId, code: 'internal-error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { deleted, failed }
}

/**
 * Restore a batch of Sessions from the recycle bin. A failure on one id never
 * stops the rest; each result is reported.
 * @param ctx - the plugin context.
 * @param sessionIds - validated Session ids.
 * @returns `{ restored, failed }` with one entry per input id.
 */
async function restoreBatch(ctx, sessionIds) {
  const restored = []
  const failed = []
  for (const sessionId of sessionIds) {
    try {
      const result = await restoreSession(ctx, sessionId)
      if (result.ok) restored.push({ sessionId, ...result.value })
      else failed.push({ sessionId, code: result.code, message: result.message, messageEn: result.messageEn })
    } catch (error) {
      failed.push({ sessionId, code: 'internal-error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { restored, failed }
}

/**
 * Restore one Session from the recycle bin.
 * @param ctx - the plugin context.
 * @param sessionId - the validated Session id.
 * @returns a result object.
 */
async function restoreSession(ctx, sessionId) {
  return withLock(sessionId, () => restoreSessionLocked(ctx, sessionId))
}

/**
 * The body of {@link restoreSession}, already holding the Session's lock.
 *
 * The destination is **recomputed** from the recorded root and project
 * directory, not trusted from the record: a hand-edited or stale `meta.json`
 * used to be enough to make this write outside the Sessions tree.
 * @param ctx - the plugin context.
 * @param sessionId - the validated Session id.
 * @returns a result object.
 */
async function restoreSessionLocked(ctx, sessionId) {
  const entry = trashEntryDir(sessionId)
  let meta
  try {
    meta = JSON.parse(await readFile(join(entry, 'meta.json'), 'utf8'))
  } catch {
    return {
      ok: false,
      status: 404,
      code: 'trash-not-found',
      message: '回收站里没有这个会话。',
      messageEn: 'That session is not in the recycle bin.',
    }
  }
  if (meta.state === 'pending') {
    return {
      ok: false,
      status: 409,
      code: 'trash-record-incomplete',
      message: '回收站记录不完整（上次删除没有完成），无法恢复。',
      messageEn: 'The recycle-bin record is incomplete (the last deletion did not finish), so it cannot be restored.',
    }
  }
  const target = restoreTarget(ctx, sessionId, meta)
  if (target === undefined) {
    return {
      ok: false,
      status: 409,
      code: 'trash-record-incomplete',
      message: '回收站记录缺少原始目录，无法恢复。',
      messageEn: 'The recycle-bin record has no usable original directory, so it cannot be restored.',
    }
  }
  const log = join(entry, 'log')
  if (await exists(target)) {
    if (!(await exists(log))) {
      // A previous restore moved the log and crashed before dropping the entry:
      // finish that restore instead of reporting a conflict forever.
      await rm(entry, { recursive: true, force: true })
      await attachToRegistry(ctx, { ...meta, sessionId })
      return { ok: true, status: 200, value: { sessionId, logDirectory: target, alreadyRestored: true } }
    }
    return {
      ok: false,
      status: 409,
      code: 'session-exists',
      message: '原位置已被占用（该会话可能已经恢复过一次）。',
      messageEn: 'The original location is occupied; this session may already have been restored.',
    }
  }
  await mkdir(dirname(target), { recursive: true })
  await movePath(log, target)
  if (typeof meta.projectionFile === 'string' && meta.projectionFile === basename(meta.projectionFile) && meta.projectionFile !== '') {
    try {
      if (await exists(join(entry, 'projection.json'))) {
        await movePath(join(entry, 'projection.json'), join(projectionCacheRoot(), meta.projectionFile))
      }
    } catch {
      // A lost cache only costs one rebuild.
    }
  }
  const restored = { ...meta, sessionId }
  await attachToRegistry(ctx, restored)
  await rm(entry, { recursive: true, force: true })
  // No event here: the client half refreshes the Session list itself after a
  // restore. Emitting `api-session/removed` (the old behaviour) told every shell
  // the id was gone, which kept the restored row hidden until a page reload.
  return { ok: true, status: 200, value: { sessionId, logDirectory: target } }
}

/**
 * Where a trashed Session must go back to. Derived from the recorded sessions
 * root and project directory, so the record's own `logDirectory` cannot point
 * the move somewhere else.
 * @param ctx - the plugin context.
 * @param sessionId - the validated Session id.
 * @param meta - the recycle-bin record.
 * @returns the destination path, or undefined when the record is unusable.
 */
function restoreTarget(ctx, sessionId, meta) {
  const projectDir = meta.projectDir
  if (typeof projectDir !== 'string' || projectDir === '' || projectDir.includes('/') || projectDir.includes('\\')) return undefined
  const recordedRoot = typeof meta.root === 'string' && meta.root !== '' ? meta.root : sessionsRoot(ctx)
  const candidate = join(recordedRoot, projectDir, encodeSegment(sessionId))
  const declared = meta.logDirectory
  if (typeof declared === 'string' && declared !== '' && declared !== candidate) return undefined
  return candidate
}

/**
 * Destroy one recycle-bin entry.
 * @param sessionId - the validated Session id.
 * @returns a result object.
 */
async function purgeSession(sessionId) {
  return withLock(sessionId, async () => {
    const entry = trashEntryDir(sessionId)
    if (!(await exists(entry))) {
      return {
        ok: false,
        status: 404,
        code: 'trash-not-found',
        message: '回收站里没有这个会话。',
        messageEn: 'That session is not in the recycle bin.',
      }
    }
    await rm(entry, { recursive: true, force: true })
    return { ok: true, status: 200, value: { sessionId } }
  })
}

/**
 * Destroy a batch of recycle-bin entries. A failure on one id never stops the
 * rest; each result is reported.
 * @param sessionIds - validated Session ids.
 * @returns `{ purged, failed }`.
 */
async function purgeBatch(sessionIds) {
  let purged = 0
  const failed = []
  for (const sessionId of sessionIds) {
    try {
      const result = await purgeSession(sessionId)
      if (result.ok) purged += 1
      else failed.push({ sessionId, code: result.code, message: result.message, messageEn: result.messageEn })
    } catch (error) {
      failed.push({ sessionId, code: 'internal-error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { purged, failed }
}

/**
 * Destroy every recycle-bin entry.
 * @returns a result object.
 */
async function emptyTrash() {
  const root = trashRoot()
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { ok: true, status: 200, value: { purged: 0, failed: [] } }
  }
  let purged = 0
  const failed = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // Scratch copies left by an interrupted deletion are not bin entries; they
    // are swept here so they cannot accumulate, but never counted as purged.
    if (entry.name.startsWith('.')) {
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => {})
      continue
    }
    const sessionId = decodeSegment(entry.name)
    try {
      // Serialised against delete/restore on the same id: emptying the bin used
      // to be able to delete an entry between a restore's existence check and
      // its move, destroying the log the restore was about to move back.
      await withLock(sessionId, () => rm(join(root, entry.name), { recursive: true, force: true }))
      purged += 1
    } catch {
      failed.push(sessionId)
    }
  }
  return { ok: true, status: 200, value: { purged, failed } }
}

/**
 * Read a small JSON request body.
 * @param req - the HTTP request.
 * @returns the parsed object (an empty body parses as `{}`).
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'payload-too-large', `请求体超过 ${MAX_BODY_BYTES} 字节 / body exceeds ${MAX_BODY_BYTES} bytes`)
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw httpError(400, 'bad-request', '请求体不是合法 JSON / body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'bad-request', '请求体必须是 JSON 对象 / body must be a JSON object')
  }
  return parsed
}

/**
 * An error carrying the HTTP status it should be reported with.
 * @param status - HTTP status code.
 * @param code - machine-readable error code.
 * @param message - bilingual message.
 * @returns the error.
 */
function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

/**
 * Write one JSON response.
 * @param res - the HTTP response.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable payload.
 */
function writeJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Same admission check the shipped plugin routes use: the Host's connection
 * service rejects requests that did not come from an authenticated client.
 *
 * It fails **closed**: a missing service (or a guard that throws) used to fall
 * through to "allowed", which put permanent deletion behind a check that could
 * silently disappear.
 * @param ctx - the plugin context.
 * @param req - the HTTP request.
 * @returns true when the request may proceed.
 */
function admitted(ctx, req) {
  const connection = service(ctx, 'connection')
  if (connection === undefined || connection === null || typeof connection.requestRejection !== 'function') return false
  try {
    return connection.requestRejection(req) === undefined
  } catch {
    return false
  }
}

/**
 * Validate a Session id from a request body.
 * @param value - the raw value.
 * @returns the id, or undefined when malformed.
 */
function sessionIdOf(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value) ? value : undefined
}

/**
 * One failure response.
 * @param res - the HTTP response.
 * @param result - a `{ status, code, message, messageEn }` result.
 */
function writeFailure(res, result) {
  writeJson(res, result.status, {
    ok: false,
    error: { code: result.code, message: result.message, messageEn: result.messageEn },
  })
}

/**
 * Read a `sessionIds` array from a request body.
 * @param body - the parsed body.
 * @returns `{ ids }` on success, `{ error }` (an HTTP result) on failure.
 */
function batchIdsFrom(body) {
  const raw = Array.isArray(body.sessionIds) ? body.sessionIds : undefined
  const badRequest = (message) => ({
    error: {
      status: 400,
      payload: { ok: false, error: { code: 'bad-request', message } },
    },
  })
  if (raw === undefined || raw.length === 0 || raw.length > MAX_BATCH) {
    return badRequest(`sessionIds 必须是非空数组且不超过 ${MAX_BATCH} 项 / sessionIds must be a non-empty array of at most ${MAX_BATCH}`)
  }
  const ids = []
  for (const value of raw) {
    const id = sessionIdOf(value)
    if (id === undefined) {
      return badRequest('sessionIds 含有非法项 / sessionIds holds a malformed id')
    }
    if (!ids.includes(id)) ids.push(id)
  }
  return { ids }
}

/**
 * Dispatch one request to the operation it names.
 * @param ctx - the plugin context.
 * @param action - the path segment after the route prefix.
 * @param body - the parsed body.
 * @returns an HTTP result `{ status, payload }`.
 */
async function dispatch(ctx, action, body) {
  switch (action) {
    case 'list': {
      return {
        status: 200,
        payload: {
          ok: true,
          value: {
            sessions: await listSessions(ctx),
            trash: await listTrash(),
            trashDirectory: trashRoot(),
          },
        },
      }
    }
    case 'delete':
    case 'restore':
    case 'purge': {
      const sessionId = sessionIdOf(body.sessionId)
      if (sessionId === undefined) {
        return {
          status: 400,
          payload: { ok: false, error: { code: 'bad-request', message: 'sessionId 缺失或格式非法 / missing or malformed sessionId' } },
        }
      }
      if (action === 'delete') {
        const mode = body.mode === undefined || body.mode === 'trash' ? 'trash' : body.mode === 'purge' ? 'purge' : undefined
        if (mode === undefined) {
          return {
            status: 400,
            payload: { ok: false, error: { code: 'bad-request', message: 'mode 只能是 trash 或 purge / mode must be "trash" or "purge"' } },
          }
        }
        const result = await deleteSession(ctx, sessionId, { mode })
        return result.ok
          ? { status: 200, payload: { ok: true, value: result.value } }
          : { status: result.status, payload: { ok: false, error: { code: result.code, message: result.message, messageEn: result.messageEn } } }
      }
      if (action === 'restore') {
        const result = await restoreSession(ctx, sessionId)
        return result.ok
          ? { status: 200, payload: { ok: true, value: result.value } }
          : { status: result.status, payload: { ok: false, error: { code: result.code, message: result.message, messageEn: result.messageEn } } }
      }
      const result = await purgeSession(sessionId)
      return result.ok
        ? { status: 200, payload: { ok: true, value: result.value } }
        : { status: result.status, payload: { ok: false, error: { code: result.code, message: result.message, messageEn: result.messageEn } } }
    }
    case 'delete-batch':
    case 'restore-batch':
    case 'purge-batch': {
      const parsed = batchIdsFrom(body)
      if (parsed.error !== undefined) return parsed.error
      if (action === 'restore-batch') {
        return { status: 200, payload: { ok: true, value: await restoreBatch(ctx, parsed.ids) } }
      }
      if (action === 'purge-batch') {
        return { status: 200, payload: { ok: true, value: await purgeBatch(parsed.ids) } }
      }
      return { status: 200, payload: { ok: true, value: await deleteBatch(ctx, parsed.ids) } }
    }
    case 'empty-trash': {
      const result = await emptyTrash()
      return { status: 200, payload: { ok: true, value: result.value } }
    }
    default: {
      return {
        status: 404,
        payload: { ok: false, error: { code: 'unknown-action', message: `未知操作 / unknown action: ${action}` } },
      }
    }
  }
}

/**
 * Mount the management route.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      if (!admitted(ctx, req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'POST only' } })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+|\/+$/g, '')
      try {
        const body = await readJsonBody(req)
        const result = await dispatch(ctx, action, body)
        writeJson(res, result.status, result.payload)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 500
        if (status >= 500) {
          ctx.logger?.warn?.('dsh-session-manager: request failed')
          ctx.logger?.warn?.(error)
        }
        writeJson(res, status, {
          ok: false,
          error: {
            code: typeof error?.code === 'string' && status < 500 ? error.code : 'internal-error',
            message: error instanceof Error ? error.message : String(error),
          },
        })
      }
    },
  }), 'dsh-session-manager: management route')
}

/** Exports for the offline test harness (not part of the plugin contract). */
export const internals = {
  decodeSegment,
  deleteBatch,
  deleteSession,
  emptyTrash,
  encodeSegment,
  findSessionDirectory,
  listSessions,
  listTrash,
  projectionCacheFiles,
  purgeBatch,
  purgeSession,
  quiesceSession,
  restoreBatch,
  restoreSession,
  sessionsRoot,
  trashEntryDir,
  trashRoot,
  dispatch,
  /** Test hook: shorten the stop wait. */
  setStopTimeout: (ms) => { stopTimeoutMs = ms },
}
