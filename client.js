window.__ModuleLoader__.load({
  id: 'dsh-project-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/api/FJCPC-EDU/dsh-project-manager'
    const NS = 'project-manager'
    const panel = 'project-manager'
    let enterManagerSession = () => {}

    function Button({ children, ...props }) { return h('button', { ...props, style: { padding: '7px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', ...props.style } }, children) }
    async function readResponse(response) {
      const body = await response.text()
      let result
      try { result = body ? JSON.parse(body) : {} }
      catch { throw new Error(`HTTP ${response.status}: ${body.slice(0, 300) || response.statusText || 'empty response'}`) }
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
      return result
    }

    function ManagerPanel() {
      const [data, setData] = React.useState(null)
      const [text, setText] = React.useState('')
      const [workspaceId, setWorkspaceId] = React.useState('')
      const [workspaceIds, setWorkspaceIds] = React.useState([])
      const [sessionId, setSessionId] = React.useState('')
      const [mode, setMode] = React.useState('auto')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')

      const reload = React.useCallback(async () => {
        const response = await fetch(`${API}/state`, { cache: 'no-store' })
        setData(await readResponse(response))
      }, [])
      React.useEffect(() => {
        void reload().catch((error) => setNotice(error.message))
        const timer = setInterval(() => { void reload().catch(() => {}) }, 3000)
        return () => clearInterval(timer)
      }, [reload])

      const selectedWorkspace = data?.workspaces?.find((item) => item.id === workspaceId)
      const sessions = selectedWorkspace?.sessions || []
      async function dispatch(event) {
        event.preventDefault()
        setBusy(true); setNotice('正在派发…')
        try {
          const response = await fetch(`${API}/dispatch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, workspaceId, workspaceIds, sessionId, mode }) })
          const result = await readResponse(response)
          if (result.needsChoice) {
            setNotice('请先选择目标工作区。')
            return
          }
          setText(''); setSessionId(''); setWorkspaceIds([])
          setNotice(result.tasks ? `已并发派发 ${result.tasks.length} 个工作区${result.failures.length ? `；失败：${result.failures.map((item) => `${item.workspaceId}: ${item.error}`).join('；')}` : '。'}` : `已派发到 ${result.task.workspace} · ${result.sessionId}`)
          await reload()
        } catch (error) { setNotice(error.message || String(error)) }
        finally { setBusy(false) }
      }

      const status = { running: '运行中', waiting: '待输入', completed: '完成', failed: '失败' }
      return h('section', { style: { padding: 16, maxWidth: 900, margin: '0 auto', color: 'var(--dsw-alias-label-primary)', fontSize: 14 } },
        h('header', { style: { marginBottom: 16 } },
          h('h2', { style: { margin: 0, fontSize: 18 } }, '项目经理'),
          h('p', { style: { margin: '4px 0 0', color: 'var(--dsw-alias-label-secondary)' } }, '描述任务，选择项目工作区；经理会续用最近会话或为新任务创建会话，并持续显示结果。'),
          data?.managerSessionId && h(Button, { type: 'button', onClick: () => enterManagerSession(data.managerSessionId), style: { marginTop: 8 } }, '打开经理会话'),
        ),
        h('form', { onSubmit: dispatch, style: { display: 'grid', gap: 10 } },
          h('textarea', { value: text, onChange: (event) => setText(event.target.value), rows: 5, placeholder: '描述要完成的工作…', required: true, style: { width: '100%', resize: 'vertical', boxSizing: 'border-box', padding: 12, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', font: 'inherit' } }),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('select', { value: workspaceId, onChange: (event) => { setWorkspaceId(event.target.value); setSessionId('') }, style: { minWidth: 210, padding: 8, borderRadius: 8, color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)' } },
              h('option', { value: '' }, '自动匹配工作区'),
              (data?.workspaces || []).filter((item) => !item.manager).map((item) => h('option', { key: item.id, value: item.id }, `${item.title}${item.cwd ? ` · ${item.cwd}` : ''}`)),
            ),
            h('select', { value: mode, onChange: (event) => { setMode(event.target.value); if (event.target.value === 'continue') setWorkspaceIds([]) }, style: { padding: 8, borderRadius: 8, color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)' } },
              h('option', { value: 'auto' }, '自动续用/必要时新建'),
              h('option', { value: 'continue' }, '续用已有会话'),
              h('option', { value: 'new' }, '新建会话'),
            ),
            mode === 'continue' && h('select', { value: sessionId, onChange: (event) => setSessionId(event.target.value), required: true, style: { minWidth: 210, padding: 8, borderRadius: 8, color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)' } },
              h('option', { value: '' }, '选择目标会话'),
              sessions.map((item) => h('option', { key: item.id, value: item.id }, `${item.title}${item.running ? ' · 运行中' : ''}`)),
            ),
            mode !== 'continue' && h('select', { multiple: true, value: workspaceIds, onChange: (event) => setWorkspaceIds(Array.from(event.target.selectedOptions, (option) => option.value)), 'aria-label': '并发目标工作区（可选）', title: 'Ctrl/⌘ 多选；选择后将并发派发到这些工作区', style: { minWidth: 210, maxWidth: '100%', padding: 8, borderRadius: 8, color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)' } },
              (data?.workspaces || []).filter((item) => !item.manager).map((item) => h('option', { key: item.id, value: item.id }, item.title)),
            ),
            h(Button, { type: 'submit', disabled: busy || !text.trim() }, busy ? '派发中…' : '派发任务'),
          ),
        ),
        notice && h('p', { role: 'status', style: { color: 'var(--dsw-alias-label-secondary)' } }, notice),
        h('h3', { style: { margin: '24px 0 8px', fontSize: 15 } }, '任务跟踪'),
        !(data?.tasks?.length) ? h('p', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '暂无派发记录。') : h('div', { style: { display: 'grid', gap: 8 } }, data.tasks.map((task) => h('article', { key: task.id, style: { padding: 12, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10 } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } }, h('strong', null, task.workspace), h('span', { style: { color: task.status === 'failed' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' } }, status[task.status] || task.status)),
          h('p', { style: { margin: '6px 0', whiteSpace: 'pre-wrap' } }, task.text),
          h('small', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `${task.mode === 'new' ? '新会话' : '续用会话'} · ${task.sessionId} · ${new Date(task.createdAt).toLocaleString()}`),
          task.result && h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0 0', font: 'inherit' } }, task.result),
          task.error && h('p', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, task.error),
        ))),
      )
    }

    function Trash({ sessionId }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      async function remove(event) {
        event.preventDefault(); event.stopPropagation()
        if (busy) return
        setBusy(true); setError('')
        try {
          const response = await fetch(`${API}/delete-session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) })
          const result = await readResponse(response)
          if (result.complete !== true || result.failures?.length || result.failed?.length) throw new Error(result.error || result.failures?.map((item) => `${item.item}: ${item.error}`).join('; ') || result.failed?.join('; ') || '删除未完全成功')
          setError('已删除')
        } catch (reason) { setError(reason?.message || String(reason)) }
        finally { setBusy(false); setTimeout(() => setError(''), 4000) }
      }
      return h('span', { title: error || '永久删除会话', style: { display: 'inline-flex', alignItems: 'center', marginLeft: 4 } },
        h('button', { type: 'button', disabled: busy, 'aria-label': '永久删除会话', title: error || '永久删除会话', onClick: remove, style: { width: 26, height: 26, border: 0, borderRadius: 6, display: 'grid', placeItems: 'center', background: 'transparent', color: 'var(--dsw-alias-state-error-primary, #dc2626)', cursor: busy ? 'wait' : 'pointer', opacity: busy ? .5 : 1 } },
          h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }, h('path', { d: 'M3 6h18M8 6V4h8v2m3 0-.8 14H5.8L5 6m4 4v6m6-6v6', strokeLinecap: 'round', strokeLinejoin: 'round' })),
        ),
        error && h('span', { role: 'status', style: { position: 'absolute', right: 8, bottom: 34, zIndex: 20, maxWidth: 320, padding: '5px 8px', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-2)', color: error === '已删除' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-error-primary)', boxShadow: '0 2px 10px #0003' } }, error),
      )
    }

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        enterManagerSession = (sessionId) => { void ctx.sessions?.enter?.(sessionId) }
        ctx.effect(() => ctx.locale.register(NS, { zh: { title: '项目经理' }, en: { title: 'Project Manager' } }))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel, locale: NS }, ManagerPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: panel, locale: NS, order: 5, label: () => '项目经理' }, () => h('span', { 'aria-hidden': true }, '▦')))
        ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'permanent-delete', order: 900 }, Trash))
      },
    }
  },
})
