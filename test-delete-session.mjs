import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deleteSession, installSessionDeleteFilter } from './delete-session.mjs'

const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-delete-session-'))
process.env.DSH_HOME = temp

const put = async (relative, body = 'fixture') => {
  const file = path.join(temp, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, body)
  return file
}
const ctxFor = ({ registry, schedules, query, stop = [], controller, agents: suppliedAgents, persistence: suppliedPersistence } = {}) => {
  const live = new Map(), liveSessions = new Map()
  const agents = suppliedAgents || {
    get(id) { return live.get(id) },
    enter(agent) { live.set(agent.id, agent) },
    async create({ sessionId }) {
      const session = { id: sessionId }
      const agent = { id: sessionId, session }
      live.set(sessionId, agent); liveSessions.set(sessionId, session)
      return { agent, async dispose() { stop.push(`dispose:${sessionId}`); live.delete(sessionId); liveSessions.delete(sessionId) } }
    },
    async resume({ resumeSessionId }) { return this.create({ sessionId: resumeSessionId }) },
    async createFromData(data) { return this.create({ sessionId: data.header.id }) },
  }
  const services = {
    agents,
    sessions: { get(id) { return liveSessions.get(id) }, enter(session) { liveSessions.set(session.id, session) } },
    sessionPersistence: suppliedPersistence || { async open() {}, async create() {} },
  }
  return {
  get(name) {
    return ({
      ...services,
      sessionController: controller || {
        async cancel({ sessionId }) { stop.push(`cancel:${sessionId}`) },
        async wait() { return { reason: 'idle', state: { queue: [], pendingInput: [] } } },
      },
      workspaceRegistry: registry,
      schedule: schedules,
      sessionQuery: query,
    })[name]
  },
  async parallel(name, value) { stop.push(`${name}:${value.sessionId}`) },
  emit(name, value) { stop.push(`${name}:${value}`) },
  }
}
const countRows = (file, sql) => { const db = new DatabaseSync(file); try { return Number(db.prepare(sql).get().n) } finally { db.close() } }

try {
  // Isolate matching from unrelated sessions and shared attachments.
  const log = await put('sessions/project-a/target-1/session.v4.jsonl.zstd')
  const sibling = await put('sessions/project-a/other/session.v4.jsonl.zstd')
  const rewind = await put('rewind-snapshots/target-1/state.json')
  const otherRewind = await put('rewind-snapshots/other/state.json')
  const cache = await put('storages/session_projcache/sessions/target-1.json')
  const otherCache = await put('storages/session_projcache/sessions/other.json')
  const attachment = await put('attachments/v1/objects/shared.bin')
  const chatIndex = path.join(temp, 'bot', 'chat-index.sqlite')
  const usage = path.join(temp, 'bot', 'usage.sqlite')
  await mkdir(path.dirname(chatIndex), { recursive: true })
  for (const file of [chatIndex, usage]) {
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE lines (session TEXT); CREATE TABLE marks (session TEXT); CREATE TABLE calls (session TEXT); CREATE TABLE owners (session TEXT); CREATE TABLE kinds (session TEXT);')
    for (const table of ['lines', 'marks', 'calls', 'owners', 'kinds']) {
      db.prepare(`INSERT INTO ${table} VALUES (?)`).run('session-target-1')
      db.prepare(`INSERT INTO ${table} VALUES (?)`).run('session-other')
    }
    db.close()
  }

  const workspace = {
    id: 'project-a', sessionIds: ['target-1', 'other'],
    async detachSession(id) { this.sessionIds = this.sessionIds.filter((item) => item !== id) },
  }
  const registry = {
    archivedSessionIds: ['target-1'],
    async unpinSession(id) { assert.equal(id, 'target-1') },
    async unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter((item) => item !== id) },
    list() { return [workspace] },
  }
  const jobs = [
    { id: 'job-target', target: { kind: 'session', sessionId: 'target-1' } },
    { id: 'job-other', target: { kind: 'session', sessionId: 'other' } },
  ]
  const schedules = {
    async catalog() { return jobs },
    async edit({ id, action }) { assert.equal(action, 'delete'); const i = jobs.findIndex((job) => job.id === id); if (i < 0) return {}; jobs.splice(i, 1); return { deleted: true } },
  }
  const query = { async listSessions() { return [{ header: { id: 'target-1' } }, { header: { id: 'other' } }] } }
  const stop = []
  const ctx = ctxFor({ registry, schedules, query, stop })
  const disposeFilter = installSessionDeleteFilter(ctx)

  const preview = await deleteSession(ctx, 'target-1', { dryRun: true })
  assert.equal(preview.targets.length, 3)
  assert.deepEqual(preview.schedules.matched, ['job-target'])
  assert.equal((await readFile(log, 'utf8')), 'fixture')
  assert.equal(stop.length, 0)

  const result = await deleteSession(ctx, 'target-1')
  assert.equal(result.tombstone, true)
  assert.equal(result.complete, true)
  assert.equal(result.failures.length, 0, JSON.stringify(result.failures))
  assert.equal(await exists(log), false)
  assert.equal(await exists(rewind), false)
  assert.equal(await exists(cache), false)
  assert.equal(await exists(sibling), true)
  assert.equal(await exists(otherRewind), true)
  assert.equal(await exists(otherCache), true)
  assert.equal(await exists(attachment), true)
  assert.deepEqual(workspace.sessionIds, ['other'])
  assert.deepEqual(registry.archivedSessionIds, [])
  assert.deepEqual(jobs.map((job) => job.id), ['job-other'])
  assert.equal(countRows(chatIndex, "SELECT count(*) AS n FROM lines WHERE session='session-target-1'"), 0)
  assert.equal(countRows(chatIndex, "SELECT count(*) AS n FROM lines WHERE session='session-other'"), 1)
  assert.equal(countRows(usage, "SELECT count(*) AS n FROM calls WHERE session='session-target-1'"), 0)
  assert.equal(countRows(usage, "SELECT count(*) AS n FROM calls WHERE session='session-other'"), 1)
  assert.deepEqual((await query.listSessions()).map((row) => row.header.id), ['other'])
  assert.ok(stop.includes('cancel:target-1'))
  assert.ok(stop.includes('workspace/session-stop:target-1'))
  assert.ok(stop.includes('api-session/removed:target-1'))

  const repeated = await deleteSession(ctx, 'target-1')
  assert.equal(repeated.alreadyDeleted, true)
  assert.equal(await exists(attachment), true)

  const activeLog = await put('sessions/project-a/active-1/session.v4.jsonl.zstd')
  const failedStop = await deleteSession(ctxFor({ controller: { async cancel() { throw new Error('cancel failed') } } }), 'active-1')
  assert.equal(failedStop.complete, false)
  assert.equal(await exists(activeLog), true)

  const waitingLog = await put('sessions/project-a/waiting-1/session.v4.jsonl.zstd')
  const waiting = await deleteSession(ctxFor({ controller: {
    async cancel() {},
    async wait() { return { reason: 'input-required', state: { queue: [], pendingInput: ['approval'] } } },
  } }), 'waiting-1')
  assert.equal(waiting.complete, false)
  assert.equal(await exists(waitingLog), true)

  const retryLog = await put('sessions/project-a/retry-1/session.v4.jsonl.zstd')
  let detachAttempts = 0
  const retryWorkspace = {
    id: 'retry-project', sessionIds: ['retry-1'],
    async detachSession(id) {
      assert.equal(id, 'retry-1')
      if (++detachAttempts === 1) throw new Error('registry temporarily unavailable')
      this.sessionIds = []
    },
  }
  const retryRegistry = { archivedSessionIds: [], async unpinSession() {}, list() { return [retryWorkspace] } }
  const noSchedules = { async catalog() { return [] }, async edit() { return { deleted: true } } }
  const firstAttempt = await deleteSession(ctxFor({ registry: retryRegistry, schedules: noSchedules }), 'retry-1')
  assert.equal(firstAttempt.complete, false)
  assert.equal(await exists(retryLog), false)
  const retryAttempt = await deleteSession(ctxFor({ registry: retryRegistry, schedules: noSchedules }), 'retry-1')
  assert.equal(retryAttempt.complete, true)
  assert.equal(detachAttempts, 2)

  // Captured public lifecycle ownership: disposal drains writes BEFORE final
  // discovery, removes both live registrations, and bars later activation.
  const emptyRegistry = { archivedSessionIds: [], async unpinSession() {}, list() { return [] } }
  const liveStop = []
  const liveCtx = ctxFor({ registry: emptyRegistry, schedules: noSchedules, stop: liveStop })
  installSessionDeleteFilter(liveCtx)
  const liveAgents = liveCtx.get('agents')
  const liveHandle = await liveAgents.create({ sessionId: 'owned-1' })
  const originalDispose = liveHandle.dispose
  liveHandle.dispose = async () => {
    await put('sessions/project-a/owned-1/session.v4.jsonl.zstd', 'last drained event')
    await put('storages/session_projcache/sessions/owned-1.json', 'last checkpoint')
    await originalDispose()
  }
  const owned = await deleteSession(liveCtx, 'owned-1')
  assert.equal(owned.complete, true, JSON.stringify(owned.failures))
  assert.ok(liveStop.indexOf('cancel:owned-1') < liveStop.indexOf('dispose:owned-1'))
  assert.equal(liveAgents.get('owned-1'), undefined)
  assert.equal(liveCtx.get('sessions').get('owned-1'), undefined)
  assert.equal(await exists(path.join(temp, 'storages/session_projcache/sessions/owned-1.json')), false)
  assert.equal(await exists(path.join(temp, 'sessions/project-a/owned-1/session.v4.jsonl.zstd')), false)
  await assert.rejects(liveAgents.resume({ resumeSessionId: 'owned-1' }), /permanently deleted/)

  // A new registry after Host restart must recover the durable admission ban,
  // including synchronous registry entry and legacy read-open migration.
  const restarted = ctxFor({ registry: emptyRegistry, schedules: noSchedules, controller: {
    async cancel() {}, async wait() { throw new Error('missing Session must not be waited on') },
  } })
  installSessionDeleteFilter(restarted)
  await assert.rejects(restarted.get('agents').create({ sessionId: 'owned-1' }), /permanently deleted/)
  await assert.rejects(restarted.get('agents').resume({ resumeSessionId: 'owned-1' }), /permanently deleted/)
  await assert.rejects(restarted.get('agents').createFromData({ header: { id: 'owned-1' } }), /permanently deleted/)
  await assert.rejects(restarted.get('sessionPersistence').open('owned-1', 'read'), /permanently deleted/)
  await assert.rejects(restarted.get('sessionPersistence').open('owned-1', 'write'), /permanently deleted/)
  assert.throws(() => restarted.get('sessions').enter({ id: 'owned-1' }), /permanently deleted/)
  const cleanedAgain = await deleteSession(restarted, 'owned-1')
  assert.equal(cleanedAgain.complete, true, JSON.stringify(cleanedAgain.failures))

  // A foreign pre-activation owner cannot be torn down through a bare Agent.
  const foreignCtx = ctxFor({ registry: emptyRegistry, schedules: noSchedules })
  await foreignCtx.get('agents').create({ sessionId: 'foreign-1' })
  const foreignLog = await put('sessions/project-a/foreign-1/session.v4.jsonl.zstd')
  const foreign = await deleteSession(foreignCtx, 'foreign-1')
  assert.equal(foreign.complete, false)
  assert.ok(foreign.failures.some((failure) => failure.error.includes('AgentHandle.dispose capability')))
  assert.equal(await exists(foreignLog), true)
  assert.equal(foreign.tombstone, false)

  // Failed close cannot be called success or followed by destructive cleanup.
  const brokenCtx = ctxFor({ registry: emptyRegistry, schedules: noSchedules })
  installSessionDeleteFilter(brokenCtx)
  const brokenHandle = await brokenCtx.get('agents').create({ sessionId: 'close-fails' })
  brokenHandle.dispose = async () => { throw new Error('final flush failed') }
  const brokenLog = await put('sessions/project-a/close-fails/session.v4.jsonl.zstd')
  const broken = await deleteSession(brokenCtx, 'close-fails')
  assert.equal(broken.complete, false)
  assert.equal(await exists(brokenLog), true)
  assert.equal(broken.tombstone, false)

  // Registry errors are per workspace, not a break out of the whole loop.
  let secondDetached = false
  const independentRegistry = { ...emptyRegistry, list() { return [
    { id: 'fails', sessionIds: ['multi-1'], async detachSession() { throw new Error('first failed') } },
    { id: 'works', sessionIds: ['multi-1'], async detachSession() { secondDetached = true } },
  ] } }
  const multi = await deleteSession(ctxFor({ registry: independentRegistry, schedules: noSchedules }), 'multi-1')
  assert.equal(multi.complete, false)
  assert.equal(secondDetached, true)

  // A persistence backend must not broaden a Session deletion to its project.
  const pathCtx = ctxFor({ registry: emptyRegistry, schedules: noSchedules, persistence: {
    async open() { return { async close() {} } }, async create() {},
    async stat() { return { location: { path: path.join(temp, 'sessions/project-a/session.v4.jsonl.zstd') } } },
  } })
  const unsafe = await deleteSession(pathCtx, 'path-1')
  assert.equal(unsafe.complete, false)
  assert.ok(unsafe.failures.some((failure) => failure.error.includes('exact requested Session directory')))
  assert.equal(await exists(sibling), true)
  await assert.rejects(deleteSession(ctx, '../other'), /plain session identifier/)
  disposeFilter()
  console.log('delete-session: all assertions passed')
} finally {
  delete process.env.DSH_HOME
  await rm(temp, { recursive: true, force: true })
}

async function exists(file) { try { await readFile(file); return true } catch { return false } }
