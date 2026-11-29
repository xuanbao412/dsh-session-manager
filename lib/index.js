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

import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** Prefix the client half posts to; the pair must stay in sync. */
export const ROUTE_PREFIX = '/dsh-session-delete'

/** Refuse bodies larger than this: the largest field is a list of Session ids. */
const MAX_BODY_BYTES = 256 * 1024

/** A batch may not exceed this many ids in one request. */
const MAX_BATCH = 500

/**
 * How many directory / file probes one listing may have in flight. A listing
 * stats every known Session, so an unbounded fan-out would open hundreds of
 * handles at once on a large install; this keeps it brisk but polite.
 */
const LIST_CONCURRENCY = 8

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

/** Whether one UTF-16 code unit survives verbatim in a path segment. */
function isPlainCode(code) {
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 45 || code === 46 || code === 95 // - . _
}

/**
 * Escape one unsafe code unit the way the persistence backend does.
 * @param code - the UTF-16 code unit.
 * @returns the `~XXXX` escape sequence.
 */
function escapeCode(code) {
  return '~' + code.toString(16).toUpperCase().padStart(4, '0')
}

/**
 * Mirror of the persistence backend's `encodeSegment`: an injective escape of
 * any JS string into one safe path segment (`~XXXX` for unsafe code units).
 * @param raw - the Session id.
 * @returns the escaped single path segment.
 */
export function encodeSegment(raw) {
  if (raw.length === 0) return '~'
  if (raw === '.' || raw === '..') return raw.replace(/\./g, '~002E')
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    out += isPlainCode(code) ? String.fromCharCode(code) : escapeCode(code)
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
 * `stat` that reports a missing path as `undefined` instead of throwing.
 * @param path - candidate path.
 * @returns the stats, or undefined.
 */
async function statSafe(path) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

/**
 * Whether a path exists.
 * @param path - candidate path.
 * @returns true when `stat` succeeds.
 */
async function exists(path) {
  return (await statSafe(path)) !== undefined
}

/**
 * Whether a path is an existing directory.
 * @param path - candidate path.
 * @returns true when `stat` succeeds and reports a directory.
 */
async function isDirectory(path) {
  return (await statSafe(path))?.isDirectory() === true
}

/**
 * `readdir` that reports an unreadable directory as empty.
 * @param path - directory to read.
 * @returns the entries (never throws).
 */
async function readdirSafe(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Map over items with a bounded number of concurrent operations, keeping the
 * result order. `body` must handle its own failures (they would otherwise
 * reject the whole listing).
 * @param items - the items.
 * @param limit - maximum operations in flight.
 * @param body - the operation.
 * @returns one result per item, in input order.
 */
async function mapLimit(items, limit, body) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await body(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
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
 * The Workspace entities the registry holds, read defensively (an absent or
 * throwing registry simply has none).
 * @param ctx - the plugin context.
 * @returns the entities, possibly empty.
 */
function registryEntities(ctx) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return []
  try {
    return registry.list() ?? []
  } catch {
    return []
  }
}

/** The id a registry entity carries (records are wrapped inconsistently). */
function entityId(entity) {
  return entity?.record?.id ?? entity?.id
}

/** The Workspace path a registry entity carries. */
function entityPath(entity) {
  return entity?.record?.path ?? entity?.path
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
  const projects = (await readdirSafe(root)).filter((entry) => entry.isDirectory())
  const hits = await mapLimit(projects, LIST_CONCURRENCY, async (entry) => {
    const candidate = join(root, entry.name, segment)
    return (await isDirectory(candidate)) ? candidate : undefined
  })
  return hits.find((hit) => hit !== undefined)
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
 * Which Workspace owns each known Session id, for the listing's group hint.
 * @param ctx - the plugin context.
 * @returns a map from Session id to `{ workspaceId, workspacePath }`.
 */
function sessionOwners(ctx) {
  const owners = new Map()
  for (const entity of registryEntities(ctx)) {
    try {
      const owner = { workspaceId: entityId(entity), workspacePath: entityPath(entity) }
      for (const sessionId of entity?.sessionIds ?? []) owners.set(sessionId, owner)
    } catch {
      // Ownership is decoration; keep listing.
    }
  }
  return owners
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
  const owners = sessionOwners(ctx)
  const projects = (await readdirSafe(root)).filter((entry) => entry.isDirectory())
  const perProject = await mapLimit(projects, LIST_CONCURRENCY, async (project) => {
    const projectDir = join(root, project.name)
    const children = (await readdirSafe(projectDir)).filter((entry) => entry.isDirectory())
    return mapLimit(children, LIST_CONCURRENCY, async (child) => {
      const directory = join(projectDir, child.name)
      const info = await statSafe(directory)
      if (info === undefined) return undefined
      const sessionId = decodeSegment(child.name)
      const facts = await readSessionFacts(sessionId)
      const owner = owners.get(sessionId)
      return {
        sessionId,
        directory,
        title: facts.title,
        lastUsedAt: Math.max(info.mtimeMs, facts.lastPromptAt ?? 0),
        workspaceId: owner?.workspaceId,
        workspacePath: owner?.workspacePath,
        archived: archived.has(sessionId),
        pinned: pinned.has(sessionId),
        running: isRunning(ctx, sessionId),
      }
    })
  })
  return perProject.flat().filter((session) => session !== undefined)
    .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
}

/**
 * Read every recycle-bin entry.
 * @returns the entries, most recently deleted first.
 */
async function listTrash() {
  const root = trashRoot()
  // `.previous-*` is a deletion's scratch copy and never a listed entry.
  const entries = (await readdirSafe(root))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  const items = await mapLimit(entries, LIST_CONCURRENCY, async (entry) => {
    const directory = join(root, entry.name)
    let meta
    try {
      meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8'))
    } catch {
      return undefined
    }
    // A `pending` record means the move never finished: the log is not in it.
    if (meta.state === 'pending') return undefined
    return {
      sessionId: meta.sessionId ?? decodeSegment(entry.name),
      title: typeof meta.title === 'string' ? meta.title : undefined,
      deletedAt: typeof meta.deletedAt === 'number' ? meta.deletedAt : undefined,
      lastUsedAt: typeof meta.lastUsedAt === 'number' ? meta.lastUsedAt : undefined,
      workspacePath: meta.workspacePath,
      sizeBytes: await directorySize(directory),
    }
  })
  return items.filter((item) => item !== undefined)
    .sort((left, right) => (right.deletedAt ?? 0) - (left.deletedAt ?? 0))
}

/**
 * Recursive size of a directory tree, for the recycle-bin listing.
 * @param directory - the directory to measure.
 * @returns the sum of file sizes in bytes.
 */
async function directorySize(directory) {
  const entries = await readdirSafe(directory)
  const sizes = await mapLimit(entries, LIST_CONCURRENCY, async (entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return directorySize(path)
    // A file that vanished mid-walk contributes nothing.
    return (await statSafe(path))?.size ?? 0
  })
  return sizes.reduce((total, size) => total + size, 0)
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
    entities = registryEntities(ctx)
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
  const entities = registryEntities(ctx)
  let entity = entities.find((candidate) => {
    if (meta.workspaceId !== undefined && entityId(candidate) === meta.workspaceId) return true
    return meta.workspacePath !== undefined && entityPath(candidate) === meta.workspacePath
  })
  if (entity === undefined && typeof meta.projectDir === 'string' && meta.projectDir !== '') {
    // Fall back to the log's project directory (`--<normalized-cwd>--`): it is a
    // lossless-enough hint that the Workspace which owned the Session is the one
    // whose path normalizes to the same directory name.
    entity = entities.find((candidate) => {
      const path = entityPath(candidate)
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
    } else if (isPlainCode(code)) {
      readable += ch
      separatorRun = false
    } else {
      readable += escapeCode(code)
      separatorRun = false
    }
  }
  const trimmed = readable.replace(/^-+/, '') || 'root'
  return `--${trimmed.slice(0, 251)}--`
}

/**
 * One failed operation result: its HTTP status and the bilingual explanation
 * the route forwards verbatim.
 * @param status - HTTP status code.
 * @param code - machine-readable error code.
 * @param message - Chinese message.
 * @param messageEn - English message.
 * @returns the result object.
 */
function fail(status, code, message, messageEn) {
  return { ok: false, status, code, message, messageEn }
}

/** A caught value as a printable message. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a recorded name is a bare file name that may land in a directory. */
function isPlainFileName(name) {
  return typeof name === 'string' && name !== '' && name === basename(name)
}

/** Tell every connected client to drop the row, without waiting for a refresh. */
function emitRemoved(ctx, sessionId) {
  try {
    ctx.emit?.('api-session/removed', sessionId)
  } catch {
    // The event is advisory.
  }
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
    return fail(404, 'session-not-found',
      '找不到该会话的日志目录，可能已经被删除。',
      'The session log directory does not exist; it may already be gone.')
  }
  const facts = await readSessionFacts(sessionId)
  const quiet = await quiesceSession(ctx, sessionId)
  if (quiet.stillRunning) {
    return fail(409, 'session-busy',
      '该会话仍在运行，停止超时，已取消删除。请等它结束后再试。',
      'The session is still running and did not stop in time; nothing was deleted. Retry once it settles.')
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
    emitRemoved(ctx, sessionId)
    return {
      ok: true,
      status: 200,
      value: { sessionId, permanent: true, stoppedActivity: quiet.stopped, releasedLiveSession: quiet.released },
    }
  }
  const entry = trashEntryDir(sessionId)
  const owner = trashedOwner(ctx, sessionId)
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
  // A full list refresh would also omit it; this just avoids waiting for one.
  emitRemoved(ctx, sessionId)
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
function trashedOwner(ctx, sessionId) {
  for (const entity of registryEntities(ctx)) {
    let ids = []
    try {
      ids = entity?.sessionIds ?? []
    } catch {
      ids = []
    }
    if (ids.includes(sessionId)) {
      return { workspaceId: entityId(entity), workspacePath: entityPath(entity) }
    }
  }
  return {}
}

/**
 * Run one per-id operation over a batch: a failure on one id never stops the
 * rest, and every id reports exactly once.
 * @param sessionIds - validated Session ids.
 * @param run - the single-id operation.
 * @param key - the field the successful values are listed under.
 * @returns `{ [key]: [...], failed }`.
 */
async function runBatch(sessionIds, run, key) {
  const done = []
  const failed = []
  for (const sessionId of sessionIds) {
    try {
      const result = await run(sessionId)
      if (result.ok) done.push({ sessionId, ...result.value })
      else failed.push({ sessionId, code: result.code, message: result.message, messageEn: result.messageEn })
    } catch (error) {
      failed.push({ sessionId, code: 'internal-error', message: errorMessage(error) })
    }
  }
  return { [key]: done, failed }
}

/**
 * Delete a batch of Sessions sequentially.
 * @param ctx - the plugin context.
 * @param sessionIds - validated Session ids.
 * @returns `{ deleted, failed }` with one entry per input id.
 */
async function deleteBatch(ctx, sessionIds) {
  return runBatch(sessionIds, (sessionId) => deleteSession(ctx, sessionId), 'deleted')
}

/**
 * Restore a batch of Sessions from the recycle bin.
 * @param ctx - the plugin context.
 * @param sessionIds - validated Session ids.
 * @returns `{ restored, failed }` with one entry per input id.
 */
async function restoreBatch(ctx, sessionIds) {
  return runBatch(sessionIds, (sessionId) => restoreSession(ctx, sessionId), 'restored')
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
    return fail(404, 'trash-not-found',
      '回收站里没有这个会话。',
      'That session is not in the recycle bin.')
  }
  if (meta.state === 'pending') {
    return fail(409, 'trash-record-incomplete',
      '回收站记录不完整（上次删除没有完成），无法恢复。',
      'The recycle-bin record is incomplete (the last deletion did not finish), so it cannot be restored.')
  }
  const target = restoreTarget(ctx, sessionId, meta)
  if (target === undefined) {
    return fail(409, 'trash-record-incomplete',
      '回收站记录缺少原始目录，无法恢复。',
      'The recycle-bin record has no usable original directory, so it cannot be restored.')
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
    return fail(409, 'session-exists',
      '原位置已被占用（该会话可能已经恢复过一次）。',
      'The original location is occupied; this session may already have been restored.')
  }
  await mkdir(dirname(target), { recursive: true })
  await movePath(log, target)
  if (isPlainFileName(meta.projectionFile)) {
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
      return fail(404, 'trash-not-found',
        '回收站里没有这个会话。',
        'That session is not in the recycle bin.')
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
  const { purged, failed } = await runBatch(sessionIds, (sessionId) => purgeSession(sessionId), 'purged')
  return { purged: purged.length, failed }
}

/**
 * Destroy every recycle-bin entry.
 * @returns a result object.
 */
async function emptyTrash() {
  const root = trashRoot()
  const entries = (await readdirSafe(root)).filter((entry) => entry.isDirectory())
  const outcomes = await mapLimit(entries, LIST_CONCURRENCY, async (entry) => {
    const path = join(root, entry.name)
    // Scratch copies left by an interrupted deletion are not bin entries; they
    // are swept here so they cannot accumulate, but never counted as purged.
    if (entry.name.startsWith('.')) {
      await rm(path, { recursive: true, force: true }).catch(() => {})
      return undefined
    }
    const sessionId = decodeSegment(entry.name)
    try {
      // Serialised against delete/restore on the same id: emptying the bin used
      // to be able to delete an entry between a restore's existence check and
      // its move, destroying the log the restore was about to move back.
      await withLock(sessionId, () => rm(path, { recursive: true, force: true }))
      return { sessionId, purged: true }
    } catch {
      return { sessionId, purged: false }
    }
  })
  const settled = outcomes.filter((outcome) => outcome !== undefined)
  return {
    ok: true,
    status: 200,
    value: {
      purged: settled.filter((outcome) => outcome.purged).length,
      failed: settled.filter((outcome) => !outcome.purged).map((outcome) => outcome.sessionId),
    },
  }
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
 * A 400 for a request that names something malformed.
 * @param message - the bilingual explanation.
 * @returns an HTTP result.
 */
function badRequest(message) {
  return { status: 400, payload: { ok: false, error: { code: 'bad-request', message } } }
}

/**
 * An HTTP result carrying a value.
 * @param value - the operation's value.
 * @returns an HTTP result.
 */
function okResult(value) {
  return { status: 200, payload: { ok: true, value } }
}

/**
 * Turn an operation's `{ ok, status, value | code, message, messageEn }` result
 * into an HTTP result.
 * @param result - the operation's result.
 * @returns an HTTP result.
 */
function fromResult(result) {
  if (result.ok) return okResult(result.value)
  return {
    status: result.status,
    payload: { ok: false, error: { code: result.code, message: result.message, messageEn: result.messageEn } },
  }
}

/**
 * Read a `sessionIds` array from a request body.
 * @param body - the parsed body.
 * @returns `{ ids }` on success, `{ error }` (an HTTP result) on failure.
 */
function batchIdsFrom(body) {
  const raw = Array.isArray(body.sessionIds) ? body.sessionIds : undefined
  if (raw === undefined || raw.length === 0 || raw.length > MAX_BATCH) {
    return {
      error: badRequest(`sessionIds 必须是非空数组且不超过 ${MAX_BATCH} 项 / sessionIds must be a non-empty array of at most ${MAX_BATCH}`),
    }
  }
  const ids = []
  for (const value of raw) {
    const id = sessionIdOf(value)
    if (id === undefined) return { error: badRequest('sessionIds 含有非法项 / sessionIds holds a malformed id') }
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
  if (action === 'list') {
    // One round trip: the rows and the bin are independent scans.
    const [sessions, trash] = await Promise.all([listSessions(ctx), listTrash()])
    return okResult({ sessions, trash, trashDirectory: trashRoot() })
  }
  if (action === 'delete' || action === 'restore' || action === 'purge') {
    const sessionId = sessionIdOf(body.sessionId)
    if (sessionId === undefined) return badRequest('sessionId 缺失或格式非法 / missing or malformed sessionId')
    if (action === 'restore') return fromResult(await restoreSession(ctx, sessionId))
    if (action === 'purge') return fromResult(await purgeSession(sessionId))
    const mode = body.mode ?? 'trash'
    if (mode !== 'trash' && mode !== 'purge') {
      return badRequest('mode 只能是 trash 或 purge / mode must be "trash" or "purge"')
    }
    return fromResult(await deleteSession(ctx, sessionId, { mode }))
  }
  if (action === 'delete-batch' || action === 'restore-batch' || action === 'purge-batch') {
    const parsed = batchIdsFrom(body)
    if (parsed.error !== undefined) return parsed.error
    if (action === 'restore-batch') return okResult(await restoreBatch(ctx, parsed.ids))
    if (action === 'purge-batch') return okResult(await purgeBatch(parsed.ids))
    return okResult(await deleteBatch(ctx, parsed.ids))
  }
  if (action === 'empty-trash') return fromResult(await emptyTrash())
  return {
    status: 404,
    payload: { ok: false, error: { code: 'unknown-action', message: `未知操作 / unknown action: ${action}` } },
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
