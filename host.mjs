import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deleteSession, installSessionDeleteFilter } from './delete-session.mjs'

export const name = 'dsh-project-manager'
export const inject = ['connection', 'agents', 'agentPresets', 'permissionPresets', 'sessionController', 'sessionQuery', 'sessionPersistence', 'sessions', 'workspaceRegistry', 'schedule']

const API = '/api/FJCPC-EDU/dsh-project-manager'
const DATA_DIR = path.join(process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'project-manager')
const MANAGER_CWD = path.join(DATA_DIR, '项目经理')
const DATA_FILE = path.join(DATA_DIR, 'state.json')
const MAX_TASKS = 500
let ctxRef
let state = { managerSessionId: '', tasks: [] }
let statePromise
let writeChain = Promise.resolve()

function serial(fn) {
  const next = writeChain.then(fn, fn)
  writeChain = next.catch(() => {})
  return next
}

async function load() {
  if (statePromise) return statePromise
  statePromise = (async () => {
    try {
      const raw = JSON.parse(await readFile(DATA_FILE, 'utf8'))
      state = {
        managerSessionId: typeof raw?.managerSessionId === 'string' ? raw.managerSessionId : '',
        tasks: Array.isArray(raw?.tasks) ? raw.tasks.slice(-MAX_TASKS) : [],
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return state
  })()
  return statePromise
}

async function persist() {
  await mkdir(DATA_DIR, { recursive: true })
  const temp = `${DATA_FILE}.tmp`
  await writeFile(temp, JSON.stringify(state, null, 2), 'utf8')
  try { await rename(temp, DATA_FILE) }
  catch (error) {
    if (!['EEXIST', 'EPERM'].includes(error?.code)) throw error
    await unlink(DATA_FILE).catch(() => {})
    await rename(temp, DATA_FILE)
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function badRequest(message) {
  const error = new Error(message)
  error.status = 400
  return error
}

async function readBody(request) {
  try { return await request.json() } catch { throw badRequest('Invalid JSON body') }
}

function text(value) { return typeof value === 'string' ? value.trim() : '' }

async function workspaceSnapshot() {
  const controller = ctxRef.get('sessionController')
  const registry = ctxRef.get('workspaceRegistry')
  const listed = await controller?.list?.({}, new AbortController().signal)
  const items = Array.isArray(listed?.items) ? listed.items : []
  const archived = new Set(registry?.archivedSessionIds || [])
  const ids = items.map((item) => item.sessionId)
  let titles = []
  try {
    const result = ids.length ? await ctxRef.get('sessionQuery')?.readTitleSnapshots?.(ids) : []
    titles = (result || []).map((item) => item?.status === 'fulfilled' ? (typeof item.value?.title === 'string' ? item.value.title : item.value?.title?.title) || '' : '')
  } catch {}
  const byId = new Map(items.map((item) => [item.sessionId, item]))
  const titleById = new Map(ids.map((id, index) => [id, titles[index] || id]))
  const workspaces = (registry?.list?.() || []).map((workspace) => {
    const sessions = (workspace.sessionIds || []).filter((id) => id !== state.managerSessionId && !archived.has(id)).map((id) => byId.get(id)).filter(Boolean)
    const cwd = sessions.find((item) => item.cwd)?.cwd || workspace.cwd || ''
    return {
      id: String(workspace.id || workspace.key || cwd || workspace.title),
      title: String(workspace.title || workspace.name || cwd || 'Workspace'),
      cwd,
      manager: path.resolve(cwd || '').toLowerCase() === path.resolve(MANAGER_CWD).toLowerCase(),
      sessionIds: workspace.sessionIds || [],
      sessions: sessions.map((item) => ({
        id: item.sessionId,
        title: titleById.get(item.sessionId) || item.sessionId,
        cwd: item.cwd || '',
        running: !!item.running,
        updatedAt: item.updatedAt || 0,
      })),
    }
  })
  return { workspaces, sessionIds: ids, sessions: items.filter((item) => item.sessionId !== state.managerSessionId).map((item) => ({ id: item.sessionId, title: titleById.get(item.sessionId) || item.sessionId, cwd: item.cwd || '', running: !!item.running, updatedAt: item.updatedAt || 0 })) }
}

async function ensureManagerWorkspace() {
  await mkdir(MANAGER_CWD, { recursive: true })
  const registry = ctxRef.get('workspaceRegistry')
  if (!registry || typeof registry.list !== 'function' || typeof registry.create !== 'function') throw new Error('workspaceRegistry.create/list unavailable')
  const key = path.resolve(MANAGER_CWD).toLowerCase()
  if (!registry.list().some((workspace) => path.resolve(workspace.cwd || workspace.path || '').toLowerCase() === key)) await registry.create(MANAGER_CWD)
}

async function ensureManagerSession(snapshot) {
  if (state.managerSessionId && snapshot.sessionIds.includes(state.managerSessionId)) return state.managerSessionId
  const agents = ctxRef.get('agents')
  const permissionPresets = ctxRef.permissionPresets
  const permissionName = permissionPresets?.names?.find((name) => name === 'danger-full-access' || name === 'full-access')
  if (!agents?.create || !permissionName) throw new Error('无法创建项目经理 Agent：Host 未提供 full unrestricted 权限预设')
  const sessionId = randomUUID()
  const agentPreset = ctxRef.agentPresets?.defaultId
  const create = () => agents.create({
    sessionId,
    meta: { cwd: MANAGER_CWD, ...(agentPreset ? { agentPreset } : {}) },
    setup: async (agentCtx, createdAgent) => {
      if (ctxRef.agentPresets) await ctxRef.agentPresets.mount(agentCtx, agentPreset)
      if (!createdAgent?.session) throw new Error('Host 未提供项目经理 session 对象')
      permissionPresets.set(createdAgent.session, permissionName)
    },
  })
  const handle = agents.withoutInitiator ? await agents.withoutInitiator(create) : await create()
  const agent = handle?.agent
  if (!agent) throw new Error('Host 未返回项目经理 Agent')
  state.managerSessionId = agent.session?.header?.id || agent.session?.id || agent.id || sessionId
  await serial(persist)
  return state.managerSessionId
}

function matchWorkspace(input, snapshot) {
  const query = text(input).toLowerCase()
  const words = query.split(/[^\p{L}\p{N}._-]+/u).filter((word) => word.length > 1)
  const scored = snapshot.workspaces.filter((workspace) => !workspace.manager).map((workspace) => {
    const name = `${workspace.title} ${workspace.cwd}`.toLowerCase()
    const score = words.reduce((sum, word) => sum + (name.includes(word) ? Math.max(1, word.length) : 0), 0)
    return { workspace, score }
  }).sort((a, b) => b.score - a.score)
  return scored[0]?.score > 0 && scored[0].score !== scored[1]?.score ? scored[0].workspace : null
}

function userMessage(message) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: message }], source: { kind: 'user' } }
}

async function dispatchOne(input) {
  const description = text(input?.text)
  if (!description) throw badRequest('请输入要派发的任务')
  if (description.length > 20_000) throw badRequest('任务内容最多 20000 个字符')
  const controller = ctxRef.get('sessionController')
  if (!controller) throw new Error('Session controller unavailable')
  const snapshot = await workspaceSnapshot()
  let workspace = snapshot.workspaces.find((item) => item.id === input?.workspaceId && !item.manager) || matchWorkspace(description, snapshot)
  if (input?.sessionId && !input?.workspaceId) workspace = snapshot.workspaces.find((item) => item.sessionIds.includes(input.sessionId)) || null
  if (!workspace) return { needsChoice: true, workspaces: snapshot.workspaces, reason: 'No workspace matched the task.' }

  let sessionId = text(input?.sessionId)
  if (input?.mode === 'new') {
    if (!workspace.cwd) throw badRequest('所选工作区缺少工作目录，无法创建会话')
    sessionId = (await controller.create({ cwd: workspace.cwd })).sessionId
  } else if (!sessionId) {
    if (input?.mode === 'continue') throw badRequest('请选择要续用的会话')
    const recent = [...workspace.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (recent) sessionId = recent.id
    else if (workspace.cwd) sessionId = (await controller.create({ cwd: workspace.cwd })).sessionId
    else return { needsChoice: true, workspaces: snapshot.workspaces, reason: 'The workspace has no reusable session or working directory.' }
  }
  if (input?.mode !== 'new' && !workspace.sessions.some((item) => item.id === sessionId)) throw badRequest('目标会话不属于所选工作区')
  await load()
  if (state.tasks.some((item) => item.sessionId === sessionId && item.status === 'running')) throw badRequest('该会话已有一个被项目经理跟踪的任务正在运行')

  const found = await controller.resolveAgent(sessionId)
  if (!found || found.error) throw badRequest(found?.error?.message || '目标会话不可用')
  const task = {
    id: randomUUID(),
    text: description,
    workspaceId: workspace.id,
    workspace: workspace.title,
    sessionId,
    mode: input?.mode === 'new' ? 'new' : 'continue',
    reason: input?.reason || '按工作区名称/路径匹配；续用最近活动会话。',
    status: 'running',
    createdAt: Date.now(),
    startedAt: Date.now(),
    completedAt: null,
    result: '',
    error: '',
  }
  await serial(async () => {
    await load()
    state.tasks.push(task)
    state.tasks = state.tasks.slice(-MAX_TASKS)
    await persist()
  })
  try {
    found.agent.followup(userMessage(description))
  } catch (error) {
    task.status = 'failed'
    task.error = error?.message || String(error)
    task.completedAt = Date.now()
    await serial(persist)
    throw error
  }
  return { task, sessionId }
}

async function dispatch(input) {
  const ids = [...new Set(Array.isArray(input?.workspaceIds) ? input.workspaceIds.filter((id) => typeof id === 'string' && id) : [])]
  if (!ids.length) return dispatchOne(input)
  if (ids.length > 8) throw badRequest('一次最多并发派发到 8 个工作区')
  if (input?.mode === 'continue') throw badRequest('续用模式请从会话选择器指定一个会话')
  const results = await Promise.allSettled(ids.map((workspaceId) => dispatchOne({ ...input, workspaceId, sessionId: '', mode: 'new' })))
  return {
    tasks: results.filter((result) => result.status === 'fulfilled').map((result) => result.value.task),
    failures: results.flatMap((result, index) => result.status === 'rejected' ? [{ workspaceId: ids[index], error: result.reason?.message || String(result.reason) }] : []),
  }
}

async function forgetSessionState(sessionId) {
  return serial(async () => {
    await load()
    const before = state.tasks.length
    state.tasks = state.tasks.filter((task) => task.sessionId !== sessionId)
    const wasManager = state.managerSessionId === sessionId
    if (wasManager) state.managerSessionId = ''
    if (before !== state.tasks.length || wasManager) await persist()
    return { tasks: before - state.tasks.length, managerSession: wasManager }
  })
}

function captureEvent(session, event) {
  void load().then(() => {
    const task = [...state.tasks].reverse().find((item) => item.sessionId === session.id && item.status === 'running')
    if (!task) return
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) task.result = content.filter((item) => item?.type === 'text').map((item) => item.text || '').join('\n').slice(0, 12_000)
    }
    if (event.type === 'turn/end') {
      const reason = event.data?.reason?.kind
      task.completedAt = Date.now()
      task.status = reason === 'completed' ? 'completed' : reason === 'error' ? 'failed' : 'waiting'
      if (task.status === 'failed') task.error = event.data?.reason?.message || 'Turn ended with an error.'
      if (task.status === 'completed' && state.managerSessionId && state.managerSessionId !== session.id) {
        const report = `项目经理任务完成\n项目：${task.workspace}\n任务：${task.text}\n目标会话：${task.sessionId}\n结果：${task.result || '已完成；未捕获到文本摘要。'}`
        void ctxRef.get('sessionController')?.resolveAgent(state.managerSessionId).then((found) => {
          if (found && !found.error) found.agent.followup(userMessage(report))
        }).catch((error) => console.error('project-manager: completion report failed', error))
      }
    }
    if (event.type === 'user/question' || event.type === 'approval/requested') task.status = 'waiting'
    void serial(persist).catch((error) => console.error('project-manager: state save failed', error))
  }).catch((error) => console.error('project-manager: event handling failed', error))
}

export async function apply(ctx) {
  ctxRef = ctx
  await load().catch((error) => console.error('project-manager: state load failed', error))
  let deletionGuardError
  const route = (method, pathName, handler) => ctx.effect(() => ctx.connection.fetch.register({
    path: pathName,
    methods: [method],
    requestBody: 'buffered',
    fetch: async (request) => {
      try { return json(await handler(request)) }
      catch (error) { return json({ error: error?.message || String(error) }, error?.status || 500) }
    },
  }))

  route('GET', `${API}/state`, async () => {
    await load()
    await ensureManagerWorkspace()
    const snapshot = await workspaceSnapshot()
    return { ...snapshot, managerSessionId: await ensureManagerSession(snapshot), tasks: [...state.tasks].reverse() }
  })
  route('POST', `${API}/dispatch`, async (request) => dispatch(await readBody(request)))
  route('POST', `${API}/delete-session`, async (request) => {
    if (deletionGuardError) {
      const error = new Error(`永久删除服务未能初始化：${deletionGuardError.message || deletionGuardError}`)
      error.status = 503
      throw error
    }
    const input = await readBody(request)
    const result = await deleteSession(ctx, input.sessionId, { dryRun: input.dryRun === true })
    if (result.complete && !result.dryRun) {
      try { result.managerState = await forgetSessionState(result.sessionId) }
      catch (error) {
        result.failures.push({ item: 'project manager state', error: error?.message || String(error) })
        result.complete = false
      }
    }
    return result
  })

  try {
    const disposeSessionDeleteFilter = installSessionDeleteFilter(ctx, process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
    ctx.effect?.(disposeSessionDeleteFilter)
  } catch (error) {
    deletionGuardError = error
    console.error('project-manager: permanent-delete guard unavailable', error)
  }

  ctx.on?.('session/event', captureEvent)
}
