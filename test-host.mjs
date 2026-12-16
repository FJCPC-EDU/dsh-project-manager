import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-project-manager-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE_DIR = home
const { apply } = await import(`./host.mjs?test=${Date.now()}`)
const routes = new Map()
const listeners = new Map()
const sent = []
let created = 0
const items = [
  { sessionId: 's-1', cwd: 'C:/work/alpha', running: false, updatedAt: 2 },
  { sessionId: 's-2', cwd: 'C:/work/beta', running: false, updatedAt: 1 },
]
const workspaces = [
  { id: 'alpha', title: 'Alpha', cwd: 'C:/work/alpha', sessionIds: ['s-1'], async detachSession(id) { this.sessionIds = this.sessionIds.filter((item) => item !== id) } },
  { id: 'beta', title: 'Beta', cwd: 'C:/work/beta', sessionIds: ['s-2'] },
]
const controller = {
  async list() { return { items } },
  async create({ cwd }) { const sessionId = `new-${++created}`; items.push({ sessionId, cwd, running: false }); workspaces.find((workspace) => workspace.cwd === cwd).sessionIds.push(sessionId); return { sessionId } },
  async cancel() {},
  async wait() { return { reason: 'idle', state: { queue: [], pendingInput: [] } } },
  async resolveAgent(sessionId) { return { agent: { session: { id: sessionId }, followup(message) { sent.push({ sessionId, message }) } } } },
}
const registry = {
  archivedSessionIds: [],
  async unpinSession() {},
  list() { return workspaces },
}
const lifecycleServices = {
  agents: {
    get() {}, enter() {},
    async create({ sessionId }) { return { agent: { id: sessionId }, async dispose() {} } },
    async resume({ resumeSessionId }) { return this.create({ sessionId: resumeSessionId }) },
    async createFromData(data) { return this.create({ sessionId: data.header.id }) },
  },
  sessions: { get() {}, enter() {} },
  sessionPersistence: { async open() {}, async create() {} },
}
const ctx = {
  connection: { fetch: { register(route) { routes.set(`${route.methods[0]} ${route.path}`, route.fetch); return () => routes.delete(`${route.methods[0]} ${route.path}`) } } },
  effect(fn) { return fn() },
  get(name) {
    return {
      ...lifecycleServices,
      sessionController: controller,
      sessionQuery: { async readTitleSnapshots(ids) { return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: `Title ${id}` } } })) } },
      workspaceRegistry: registry,
      schedule: { async catalog() { return [] }, async edit() { return { deleted: true } } },
    }[name]
  },
  async parallel() {},
  on(name, listener) { listeners.set(name, listener) },
}
const call = (method, route, body) => routes.get(`${method} ${route}`)(new Request(`http://localhost${route}`, body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))

try {
  await apply(ctx)
  let response = await call('GET', '/api/project-manager/state')
  let state = await response.json()
  assert.equal(state.workspaces.length, 2)
  assert.equal(state.workspaces[0].sessions[0].title, 'Title s-1')
  assert.equal(state.managerSessionId, 'new-1')

  response = await call('POST', '/api/project-manager/dispatch', { text: '修复 alpha 项目问题', workspaceId: 'alpha', mode: 'continue', sessionId: 's-1' })
  let dispatched = await response.json()
  assert.equal(response.status, 200)
  assert.equal(dispatched.task.status, 'running')
  assert.equal(sent[0].sessionId, 's-1')
  assert.equal(sent[0].message.content[0].text, '修复 alpha 项目问题')

  const receive = listeners.get('session/event')
  receive({ id: 's-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已修复并通过测试' }] } } })
  receive({ id: 's-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  response = await call('GET', '/api/project-manager/state')
  state = await response.json()
  assert.equal(state.tasks[0].status, 'completed')
  assert.equal(state.tasks[0].result, '已修复并通过测试')

  response = await call('POST', '/api/project-manager/delete-session', { sessionId: 's-1' })
  const deletion = await response.json()
  assert.equal(response.status, 200)
  assert.equal(deletion.complete, true, JSON.stringify(deletion.failures))
  assert.equal(deletion.managerState.tasks, 1)
  response = await call('GET', '/api/project-manager/state')
  state = await response.json()
  assert.equal(state.tasks.length, 0)

  response = await call('POST', '/api/project-manager/dispatch', { text: '处理未知项目问题', mode: 'auto' })
  assert.equal((await response.json()).needsChoice, true)

  response = await call('POST', '/api/project-manager/dispatch', { text: '给 alpha 加一个新功能', workspaceId: 'alpha', mode: 'new' })
  dispatched = await response.json()
  assert.equal(dispatched.task.mode, 'new')
  assert.equal(dispatched.sessionId, 'new-2')
  console.log('project-manager host checks passed')
} finally {
  await rm(home, { recursive: true, force: true })
}
