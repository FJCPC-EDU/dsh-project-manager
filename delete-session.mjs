import { DatabaseSync } from 'node:sqlite'
import { lstat, mkdir, readdir, readFile, rm, writeFile, rename } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

// DSH has no persistence/session hard-delete API. Stop uses SessionController.cancel
// plus workspace/session-stop; storage and the sessionQuery list filter are the
// documented-community fallback. The Host must install the filter at activation.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const INDEX_STORES = [
  { name: 'chat-index', file: ['bot', 'chat-index.sqlite'], tables: ['lines', 'marks'] },
  { name: 'usage', file: ['bot', 'usage.sqlite'], tables: ['calls', 'marks', 'owners', 'kinds'] },
]
const filterByQuery = new WeakMap()
const lifecycleByAgents = new WeakMap()
let writeChain = Promise.resolve()

const service = (ctx, name) => { try { return ctx?.get?.(name) } catch { return undefined } }
const inside = (root, target) => {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
const exists = async (file) => { try { await lstat(file); return true } catch { return false } }

async function hasSymlinkAncestor(root, target) {
  const relative = path.relative(root, target)
  let current = root
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try { if ((await lstat(current)).isSymbolicLink()) return true }
    catch (error) { if (error?.code === 'ENOENT') return false; throw error }
  }
  return false
}

function assertSessionId(id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id) || id === '.' || id === '..') {
    throw new TypeError('sessionId must be a plain session identifier')
  }
  return id
}

async function resolveHome(ctx, sessionId) {
  if (process.env.DSH_HOME) return path.resolve(process.env.DSH_HOME)
  const persistence = service(ctx, 'sessionPersistence')
  let location
  try { location = (await persistence?.stat?.(sessionId))?.location?.path } catch {}
  if (!location) {
    try {
      const rows = await persistence?.list?.()
      location = rows?.find((row) => typeof row?.location?.path === 'string')?.location.path
    } catch {}
  }
  if (!location) throw new Error('cannot determine DSH_HOME')
  // Host logs are DSH_HOME/sessions/<project>/<session>/session.*
  return path.resolve(path.dirname(location), '..', '..', '..')
}

async function measure(target) {
  let bytes = 0, files = 0
  const walk = async (current, depth = 0) => {
    let info
    try { info = await lstat(current) } catch { return }
    if (info.isSymbolicLink()) { files++; bytes += info.size; return }
    if (!info.isDirectory()) { files++; bytes += info.size; return }
    if (depth >= 6) return
    for (const name of await readdir(current)) await walk(path.join(current, name), depth + 1)
  }
  await walk(target)
  return { bytes, files }
}

async function collectTargets(ctx, home, sessionId, failures) {
  const targets = new Map()
  const add = async (candidate, kind) => {
    if (!candidate) return
    const target = path.resolve(candidate)
    if (!inside(home, target) || target === home) {
      failures.push({ item: kind, error: `refused path outside DSH_HOME: ${target}` })
      return
    }
    if (!(await exists(target))) return
    if (await hasSymlinkAncestor(home, target)) return // never follow a link into another Session or outside the home
    targets.set(process.platform === 'win32' ? target.toLowerCase() : target, { path: target, kind })
  }

  const persistence = service(ctx, 'sessionPersistence')
  try {
    const logPath = (await persistence?.stat?.(sessionId))?.location?.path
    if (typeof logPath === 'string') {
      const resolved = path.resolve(logPath)
      const directory = path.dirname(resolved)
      const relative = path.relative(path.join(home, 'sessions'), directory).split(path.sep)
      if (relative.length === 2 && relative[0] && !['.', '..'].includes(relative[0]) && sessionKeys(sessionId).includes(relative[1]) && /^session\.[^/\\]+$/.test(path.basename(resolved))) {
        await add(directory, 'session-log')
      } else failures.push({ item: 'session-log', error: 'persistence path is not the exact requested Session directory' })
    }
  } catch (error) { failures.push({ item: 'session-log lookup', error: String(error?.message ?? error) }) }

  const sessionsRoot = path.join(home, 'sessions')
  try {
    for (const project of await readdir(sessionsRoot)) {
      await add(path.join(sessionsRoot, project, sessionId), 'session-log')
      await add(path.join(sessionsRoot, project, `session-${sessionId}`), 'session-log')
    }
  } catch (error) { if (error?.code !== 'ENOENT') failures.push({ item: 'session log scan', error: error.message }) }

  for (const stem of [sessionId, `session-${sessionId}`]) {
    await add(path.join(home, 'rewind-snapshots', stem), 'rewind-snapshot')
    for (const suffix of ['', '.json', '.json.tmp', '.tmp']) {
      await add(path.join(home, 'storages', 'session_projcache', 'sessions', `${stem}${suffix}`), 'projection-cache')
    }
  }
  return [...targets.values()]
}

function sessionKeys(id) { return [id, `session-${id}`] }

function inspectSqlite(home, sessionId, dryRun, failures) {
  const report = {}
  for (const store of INDEX_STORES) {
    const file = path.join(home, ...store.file)
    if (!existsSync(file)) continue
    let db
    const result = { removed: 0, rows: [] }
    try {
      db = dryRun ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
      if (!dryRun) db.exec('PRAGMA busy_timeout = 4000')
      const keys = sessionKeys(sessionId)
      for (const table of store.tables) {
        const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
        if (!tableExists) continue
        const columns = db.prepare(`PRAGMA table_info("${table}")`).all()
        if (!columns.some((column) => column.name === 'session')) continue
        for (const key of keys) {
          if (dryRun) {
            const n = Number(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "session" = ?`).get(key)?.n ?? 0)
            if (n) { result.removed += n; result.rows.push({ table, count: n }) }
          } else {
            const count = Number(db.prepare(`DELETE FROM "${table}" WHERE "session" = ?`).run(key).changes ?? 0)
            if (count) { result.removed += count; result.rows.push({ table, count }) }
          }
        }
      }
    } catch (error) { failures.push({ item: `${store.name} index`, error: error.message }) }
    finally { try { db?.close() } catch {} }
    report[store.name] = result
  }
  return report
}

async function purgeSchedules(ctx, sessionId, dryRun, failures) {
  const schedule = service(ctx, 'schedule')
  const report = { deleted: [], matched: [], skipped: [] }
  if (!schedule?.catalog || !schedule?.edit) {
    failures.push({ item: 'schedule cleanup', error: 'schedule service unavailable' })
    return report
  }
  let entries
  try { entries = await schedule.catalog() }
  catch (error) { failures.push({ item: 'schedule catalog', error: error.message }); return report }
  const keys = new Set(sessionKeys(sessionId))
  for (const entry of entries ?? []) {
    const target = entry?.target
    if (!(((target?.kind === 'session' || target?.kind === 'new_once') && keys.has(target.sessionId)) || entry?.involvedSessionIds?.some((id) => keys.has(id)))) continue
    if (dryRun) { report.matched.push(entry.id); continue }
    try {
      const result = await schedule.edit({ id: entry.id, action: 'delete' })
      if (result?.deleted) report.deleted.push(entry.id)
      else {
        const reason = result?.code ?? 'not deleted'
        report.skipped.push({ id: entry.id, reason })
        failures.push({ item: `schedule ${entry.id}`, error: reason })
      }
    } catch (error) { report.skipped.push({ id: entry.id, reason: error.message }); failures.push({ item: `schedule ${entry.id}`, error: error.message }) }
  }
  return report
}

async function cleanupRegistry(ctx, sessionId, failures) {
  const registry = service(ctx, 'workspaceRegistry')
  const report = { detached: [], unpinned: false, unarchived: false }
  if (!registry) {
    failures.push({ item: 'workspace registry', error: 'workspace registry unavailable' })
    return report
  }
  try {
    if (typeof registry.unpinSession !== 'function') throw new Error('workspaceRegistry.unpinSession unavailable')
    await registry.unpinSession(sessionId)
    report.unpinned = true
  }
  catch (error) { failures.push({ item: 'workspace pin', error: error.message }) }
  try {
    if (registry.archivedSessionIds?.includes(sessionId)) {
      if (typeof registry.unarchiveSession !== 'function') throw new Error('workspaceRegistry.unarchiveSession unavailable')
      await registry.unarchiveSession(sessionId)
      report.unarchived = true
    }
  } catch (error) { failures.push({ item: 'workspace archive', error: error.message }) }
  let workspaces
  try {
    if (typeof registry.list !== 'function') throw new Error('workspaceRegistry.list unavailable')
    workspaces = registry.list()
  } catch (error) { failures.push({ item: 'workspace membership', error: error.message }); return report }
  for (const workspace of workspaces) {
    if (!(workspace.sessionIds ?? []).includes(sessionId)) continue
    try {
      if (typeof workspace.detachSession !== 'function') throw new Error('workspace.detachSession unavailable')
      await workspace.detachSession(sessionId)
      report.detached.push(workspace.id ?? workspace.path ?? 'workspace')
    } catch (error) { failures.push({ item: `workspace membership ${workspace.id ?? workspace.path ?? 'workspace'}`, error: error.message }) }
  }
  return report
}

// Public AgentHandle.dispose is the lifecycle capability (dsh-agent/src/index.ts).
// Capture handles returned after activation, never reach into private owner fields.
// Existing foreign-owned Agents require a Host release API; deleting their files
// while a write handle is still alive is deliberately refused.
function installLifecycleGuard(ctx, home) {
  const agents = service(ctx, 'agents')
  const sessions = service(ctx, 'sessions')
  const persistence = service(ctx, 'sessionPersistence')
  if (!agents || !sessions || !persistence) throw new Error('agents, sessions and sessionPersistence are required for safe deletion')
  const installed = lifecycleByAgents.get(agents)
  if (installed) return installed
  if (typeof agents.get !== 'function' || typeof sessions.get !== 'function') throw new Error('live Agent/Session lookup unavailable')
  let blocked
  try {
    const data = JSON.parse(readFileSync(tombstonePath(home), 'utf8'))
    if (!Array.isArray(data?.ids)) throw new Error('deleted-session tombstone file has an invalid shape')
    blocked = new Set(data.ids)
  } catch (error) { if (error?.code !== 'ENOENT') throw error; blocked = new Set() }
  const handles = new Map(), pending = new Map(), restores = []
  const originalOpen = persistence.open
  const track = (id, operation) => {
    let admissions = pending.get(id)
    if (!admissions) pending.set(id, admissions = new Set())
    admissions.add(operation)
    void operation.finally(() => {
      admissions.delete(operation)
      if (!admissions.size) pending.delete(id)
    }).catch(() => {})
    return operation
  }
  const assertAllowed = (id) => {
    if (blocked.has(id)) throw new Error(`Session ${id} is being permanently deleted or was deleted`)
  }
  const admit = async (id) => {
    assertAllowed(id)
    if ((await readTombstones(home)).has(id)) blocked.add(id)
    assertAllowed(id)
  }
  const wrap = (object, key, wrapper) => {
    const original = object[key]
    if (typeof original !== 'function') throw new Error(`${key} unavailable; cannot prevent Session resurrection`)
    const replacement = wrapper(original)
    object[key] = replacement
    if (object[key] !== replacement) throw new Error(`${key} is not replaceable`)
    restores.push(() => { if (object[key] === replacement) object[key] = original })
  }
  try {
    for (const method of ['create', 'resume', 'createFromData']) {
      wrap(agents, method, (original) => function (...args) {
        const id = method === 'createFromData' ? args[0]?.header?.id : method === 'resume' ? args[0]?.resumeSessionId : args[0]?.sessionId
        const operation = (async () => {
          if (typeof id !== 'string') throw new Error(`unsupported agents.${method} identity contract`)
          await admit(id)
          const handle = await original.apply(this, args)
          if (handle?.agent?.id !== id || typeof handle.dispose !== 'function') throw new Error(`agents.${method} did not return an AgentHandle`)
          handles.set(id, handle)
          if (blocked.has(id)) { await handle.dispose(); throw new Error(`Session ${id} admission raced with deletion`) }
          return handle
        })()
        return track(id, operation)
      })
    }
    wrap(persistence, 'open', (original) => function (id, access, ...rest) {
      return track(id, (async () => {
        // Legacy read opens can perform migration, so reads are also barred.
        await admit(id)
        const handle = await original.call(this, id, access, ...rest)
        if (blocked.has(id)) { await handle.close(); throw new Error(`Session ${id} open raced with deletion`) }
        return handle
      })())
    })
    wrap(persistence, 'create', (original) => function (header, ...rest) {
      return track(header?.id, (async () => {
        await admit(header?.id)
        const handle = await original.call(this, header, ...rest)
        if (blocked.has(header.id)) { await handle.close(); throw new Error(`Session ${header.id} creation raced with deletion`) }
        return handle
      })())
    })
    for (const registry of [agents, sessions]) {
      wrap(registry, 'enter', (original) => function (entry, ...rest) {
        assertAllowed(entry?.id)
        return original.call(this, entry, ...rest)
      })
    }
  } catch (error) { for (const restore of restores.reverse()) restore(); throw error }
  const guard = {
    async blockAndDrain(id) {
      blocked.add(id)
      // Admissions that already crossed the persistence barrier must finish
      // before live ownership is inspected or any directory is removed.
      await Promise.allSettled([...(pending.get(id) ?? [])])
    },
    async release(id) {
      const liveAgent = agents.get(id), liveSession = sessions.get(id)
      const handle = handles.get(id)
      if (liveAgent || liveSession) {
        if (!handle || handle.agent !== liveAgent || handle.agent.session !== liveSession) throw new Error('live Session owner has no captured AgentHandle.dispose capability; restart Host with the plugin active before resuming this Session')
        await handle.dispose() // stops, awaits idle, closes data, then unregisters both
      }
      if (agents.get(id) || sessions.get(id)) throw new Error('Agent/Session remained registered after lifecycle disposal')
      handles.delete(id)
      // A direct persistence consumer may own a writer without an Agent. An
      // exclusive write open proves it released ownership; never delete under it.
      if (await persistence.stat?.(id)) {
        const probe = await originalOpen.call(persistence, id, 'write')
        await probe.close()
      }
    },
    unblock(id) { blocked.delete(id) },
  }
  // Guards intentionally live for the registry lifetime, including plugin reload:
  // withdrawing a write barrier would revive retained bare Agent references.
  lifecycleByAgents.set(agents, guard)
  return guard
}

async function stopSession(ctx, sessionId, failures, waitForIdle = true) {
  let stopped = true
  try {
    const controller = service(ctx, 'sessionController')
    if (!controller?.cancel) {
      failures.push({ item: 'session cancel', error: 'sessionController.cancel unavailable' })
      stopped = false
    }
    else await controller.cancel({ sessionId })
  }
  catch (error) { failures.push({ item: 'session cancel', error: error.message }); stopped = false }
  try { await ctx?.parallel?.('workspace/session-stop', { sessionId }) }
  catch (error) { failures.push({ item: 'session stop', error: error.message }); stopped = false }
  if (!stopped || !waitForIdle) return stopped
  try {
    const controller = service(ctx, 'sessionController')
    if (typeof controller?.wait !== 'function') throw new Error('sessionController.wait unavailable; cannot confirm the Agent is quiescent')
    const state = await controller.wait({ sessionId, timeoutMs: 30_000 }, new AbortController().signal)
    if (state?.reason !== 'idle') throw new Error(`session did not become idle (${state?.reason ?? 'unknown'})`)
    if (state.state?.queue?.length || state.state?.pendingInput?.length) throw new Error('session still has queued work or pending input')
  } catch (error) {
    failures.push({ item: 'session quiescence', error: error?.message || String(error) })
    stopped = false
  }
  return stopped
}

const tombstonePath = (home) => path.join(home, 'project-manager', 'deleted-sessions.json')
async function readTombstones(home) {
  try {
    const data = JSON.parse(await readFile(tombstonePath(home), 'utf8'))
    if (!Array.isArray(data?.ids)) throw new Error('deleted-session tombstone file has an invalid shape')
    return new Set(Array.isArray(data.ids) ? data.ids.filter((id) => typeof id === 'string') : [])
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set()
    throw error
  }
}
async function writeTombstone(home, id) {
  const file = tombstonePath(home)
  await mkdir(path.dirname(file), { recursive: true })
  const ids = await readTombstones(home)
  ids.add(id)
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ version: 1, ids: [...ids] }), 'utf8')
  await rename(tmp, file)
}

/** Install a persistent catalog filter; call once when the Host plugin activates. */
export function installSessionDeleteFilter(ctx, home = process.env.DSH_HOME) {
  if (!home) throw new Error('DSH_HOME is required to install the deletion lifecycle guard')
  installLifecycleGuard(ctx, path.resolve(home))
  const query = service(ctx, 'sessionQuery')
  if (!query || typeof query.listSessions !== 'function') return () => {}
  if (filterByQuery.has(query)) return filterByQuery.get(query).dispose
  const original = query.listSessions
  const root = home ? path.resolve(home) : undefined
  const wrapped = async function (...args) {
    const rows = await original.apply(this, args)
    if (!Array.isArray(rows)) return rows
    if (!root) return rows
    const hidden = await readTombstones(root)
    return rows.filter((row) => !hidden.has(row?.header?.id ?? row?.sessionId ?? row?.id))
  }
  try { query.listSessions = wrapped } catch { return () => {} }
  const dispose = () => {
    if (query.listSessions === wrapped) query.listSessions = original
    filterByQuery.delete(query)
  }
  filterByQuery.set(query, { dispose })
  return dispose
}

/** Hard-delete one Session. Shared content-addressed attachments are never touched. */
export async function deleteSession(ctx, rawSessionId, options = {}) {
  const sessionId = assertSessionId(rawSessionId)
  const dryRun = options?.dryRun === true
  const execute = async () => {
    const failures = []
    const home = await resolveHome(ctx, sessionId)
    const targets = await collectTargets(ctx, home, sessionId, failures)
    let sizedTargets = await Promise.all(targets.map(async (target) => ({ ...target, ...await measure(target.path) })))
    const existingTombstones = await readTombstones(home)
    const report = {
      sessionId, dryRun, home, alreadyDeleted: existingTombstones.has(sessionId) && targets.length === 0,
      targets: sizedTargets, removed: [], failures,
      complete: false,
      registry: { detached: [], unpinned: false, unarchived: false },
      indexes: inspectSqlite(home, sessionId, true, failures),
      schedules: { deleted: [], matched: [], skipped: [] }, tombstone: existingTombstones.has(sessionId),
    }
    if (dryRun) {
      report.schedules = await purgeSchedules(ctx, sessionId, true, failures)
      return report
    }

    let lifecycle
    try {
      lifecycle = installLifecycleGuard(ctx, home)
      await lifecycle.blockAndDrain(sessionId)
    } catch (error) {
      failures.push({ item: 'session lifecycle guard', error: error?.message || String(error) })
      return report
    }
    // First stop the turn, then dispose its owner. AgentHandle.dispose drains
    // the loop, closes the write handle, removes Session/Agent registrations.
    const live = service(ctx, 'agents')?.get(sessionId) || service(ctx, 'sessions')?.get(sessionId)
    const stored = await service(ctx, 'sessionPersistence')?.stat?.(sessionId)
    const waitForIdle = Boolean(live || stored || !existingTombstones.has(sessionId))
    if (!(await stopSession(ctx, sessionId, failures, waitForIdle))) { if (!report.tombstone) lifecycle.unblock(sessionId); return report }
    try { await lifecycle.release(sessionId) }
    catch (error) {
      failures.push({ item: 'session lifecycle release', error: error?.message || String(error) })
      if (!report.tombstone) lifecycle.unblock(sessionId)
      return report
    }
    // Teardown may materialize its last log and projection cache. Discover the
    // final paths only after every owned writer has closed.
    const finalTargets = await collectTargets(ctx, home, sessionId, failures)
    sizedTargets = await Promise.all(finalTargets.map(async (target) => ({ ...target, ...await measure(target.path) })))
    report.targets = sizedTargets
    report.registry = await cleanupRegistry(ctx, sessionId, failures)
    for (const target of sizedTargets) {
      try {
        await rm(target.path, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
        report.removed.push(target)
      } catch (error) { failures.push({ item: target.kind, path: target.path, error: error.message }) }
    }
    report.schedules = await purgeSchedules(ctx, sessionId, false, failures)
    report.indexes = inspectSqlite(home, sessionId, false, failures)
    try {
      await writeTombstone(home, sessionId)
      report.tombstone = true
    } catch (error) { failures.push({ item: 'tombstone', error: error.message }) }
    try { ctx?.emit?.('api-session/removed', sessionId) }
    catch (error) { failures.push({ item: 'session list notification', error: error.message }) }
    report.complete = failures.length === 0
    return report
  }
  if (dryRun) return execute()
  const next = writeChain.then(execute, execute)
  writeChain = next.catch(() => {})
  return next
}
