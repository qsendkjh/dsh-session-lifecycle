/**
 * dsh-session-lifecycle — client half.
 *
 * Adds two entries to the per-session row menu and a trash panel reachable
 * from the sidebar rail. The panel talks to the host half over the same-origin
 * route `/dsh-session-lifecycle/api`; no host service is called directly.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-lifecycle',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const API = '/dsh-session-lifecycle/api'
    const PANEL_ID = 'dsh-session-lifecycle'
    const h = React.createElement

    const CSS = [
      '.dsl-panel{display:flex;flex-direction:column;height:100%;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;overflow:hidden}',
      '.dsl-head{padding:18px 20px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);display:flex;align-items:flex-start;gap:12px}',
      '.dsl-head-main{flex:1;min-width:0}',
      '.dsl-title{margin:0;font-size:16px;font-weight:600;line-height:1.35}',
      '.dsl-sub{margin:5px 0 0;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.dsl-iconbtn{flex:none;width:28px;height:28px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
      '.dsl-iconbtn:hover{color:var(--dsw-alias-label-primary)}',
      '.dsl-toolbar{padding:10px 20px;display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dsl-meta{flex:1;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsl-btn{font-size:11.5px;line-height:1;padding:7px 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}',
      '.dsl-btn:hover{border-color:var(--dsw-alias-brand-primary)}',
      '.dsl-btn[disabled]{opacity:.45;cursor:not-allowed}',
      '.dsl-btn.danger{color:#d9534f}',
      '.dsl-list{flex:1;overflow:auto;padding:8px 12px 24px}',
      '.dsl-empty{padding:40px 20px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.7}',
      '.dsl-entry{margin:8px 4px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}',
      '.dsl-entry-head{display:flex;gap:8px;align-items:flex-start}',
      '.dsl-entry-title{flex:1;min-width:0;font-size:13px;font-weight:600;line-height:1.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsl-entry-size{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dsl-entry-meta{margin-top:6px;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.dsl-entry-actions{margin-top:10px;display:flex;gap:8px;justify-content:flex-end}',
      '.dsl-error{margin:10px 16px;padding:10px 12px;border-radius:8px;background:rgba(217,83,79,.12);color:#d9534f;font-size:11.5px;line-height:1.6;white-space:pre-wrap}',
      '.dsl-menu-row{display:block;width:100%;padding:8px 12px;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer;border-radius:6px}',
      '.dsl-menu-row:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dsl-menu-row.danger{color:#d9534f}',
    ].join('')

    function ensureStyle() {
      if (document.getElementById('dsh-session-lifecycle-style') !== null) return
      const style = document.createElement('style')
      style.id = 'dsh-session-lifecycle-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    async function api(path, body) {
      const response = await fetch(`${API}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`接口返回了非 JSON（HTTP ${response.status}）`)
      }
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`)
      }
      return payload?.result
    }

    function formatSize(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      let value = bytes
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
    }

    function formatTime(timestamp) {
      if (!Number.isFinite(timestamp)) return '未知时间'
      try {
        return new Date(timestamp).toLocaleString()
      } catch {
        return new Date(timestamp).toISOString()
      }
    }

    function Glyph(props) {
      const size = props?.size ?? 18
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M4 7h16' }),
      h('path', { d: 'M9 7V5h6v2' }),
      h('path', { d: 'M6.5 7l.9 12.2a1 1 0 0 0 1 .8h7.2a1 1 0 0 0 1-.8L17.5 7' }),
      h('path', { d: 'M10 11v5M14 11v5' }))
    }

    function makeMenuAction(kind, ctx) {
      const isPurge = kind === 'purge'
      return function SessionLifecycleMenuAction({ sessionId, displayTitle, useMenuOpenState }) {
        ensureStyle()
        const [, setMenuOpen] = useMenuOpenState()
        const [busy, setBusy] = React.useState(false)
        const label = isPurge ? '彻底删除' : '移入回收站'
        return h('button', {
          type: 'button',
          role: 'menuitem',
          className: `dsl-menu-row${isPurge ? ' danger' : ''}`,
          disabled: busy,
          onClick: async () => {
            if (busy) return
            if (isPurge) {
              const ok = typeof globalThis.confirm === 'function'
                ? globalThis.confirm(`彻底删除会话「${displayTitle ?? sessionId}」？\n\n日志文件会被随机字节覆写后删除，且不写回收站，无法恢复。`)
                : true
              if (!ok) return
            }
            setBusy(true)
            try {
              if (isPurge) await api('/purge', { sessionId })
              else await api('/trash', { sessionId })
              try { await ctx?.get('sessions')?.refresh?.() } catch { /* list refresh is optional */ }
              setMenuOpen(false)
            } catch (error) {
              setMenuOpen(false)
              globalThis.alert?.(`${label}失败：${error instanceof Error ? error.message : String(error)}`)
            } finally {
              setBusy(false)
            }
          },
        }, busy ? `${label}中…` : label)
      }
    }

    function TrashPanel({ ctx }) {
      const [state, setState] = React.useState({
        loading: true,
        busy: '',
        error: '',
        entries: [],
        totalBytes: 0,
        retentionDays: 7,
        trashRoot: '',
      })

      const load = React.useCallback(async () => {
        try {
          const result = await api('/list')
          setState((current) => ({
            ...current,
            loading: false,
            error: '',
            entries: Array.isArray(result?.entries) ? result.entries : [],
            totalBytes: result?.totalBytes ?? 0,
            retentionDays: result?.retentionDays ?? 7,
            trashRoot: result?.trashRoot ?? '',
          }))
        } catch (error) {
          setState((current) => ({
            ...current,
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          }))
        }
      }, [])

      React.useEffect(() => {
        void load()
        const onVisible = () => {
          if (document.visibilityState === 'visible') void load()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => document.removeEventListener('visibilitychange', onVisible)
      }, [load])

      const run = async (key, operation) => {
        setState((current) => ({ ...current, busy: key, error: '' }))
        try {
          return await operation()
        } catch (error) {
          setState((current) => ({
            ...current,
            error: error instanceof Error ? error.message : String(error),
          }))
          return undefined
        } finally {
          setState((current) => ({ ...current, busy: '' }))
        }
      }

      const restore = (entry) => run(`restore:${entry.id}`, async () => {
        const result = await api('/restore', { sessionId: entry.sessionId })
        await load()
        try {
          const sessions = ctx.get('sessions')
          await sessions?.refreshProjections?.(entry.sessionId)
          await sessions?.refresh?.()
        } catch { /* optional */ }
        try {
          ctx.get('uiWorkspace')?.openSession(entry.sessionId)
        } catch { /* the row will still appear after the next workspace update */ }
        return result
      })

      const purge = (entry) => {
        const ok = typeof globalThis.confirm === 'function'
          ? globalThis.confirm(`彻底删除「${entry.title || entry.sessionId}」？\n\n日志文件会被随机字节覆写后删除，无法恢复。`)
          : true
        if (!ok) return Promise.resolve()
        return run(`purge:${entry.id}`, async () => {
          await api('/purge-entry', { sessionId: entry.sessionId })
          await load()
          try { await ctx.get('sessions')?.refresh?.() } catch { /* optional */ }
        })
      }

      const empty = async () => {
        if (state.entries.length === 0) return
        const ok = typeof globalThis.confirm === 'function'
          ? globalThis.confirm(`清空回收站中的 ${state.entries.length} 条记录？\n\n每一条都会被覆写后删除，无法恢复。`)
          : true
        if (!ok) return
        await run('empty', async () => {
          await api('/empty', {})
          await load()
          try { await ctx.get('sessions')?.refresh?.() } catch { /* optional */ }
        })
      }

      const total = state.entries.length
      return h('div', { className: 'dsl-panel' },
        h('div', { className: 'dsl-head' },
          h('div', { className: 'dsl-head-main' },
            h('h1', { className: 'dsl-title' }, '会话回收站'),
            h('p', { className: 'dsl-sub' },
              `${state.trashRoot || '~/.dsh/session-trash'} · 保留 ${state.retentionDays} 天`)),
          h('button', {
            type: 'button',
            className: 'dsl-iconbtn',
            title: '刷新',
            'aria-label': '刷新',
            disabled: state.loading || state.busy !== '',
            onClick: () => void load(),
          }, h('svg', {
            width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('path', { d: 'M20 11a8 8 0 1 0-2.3 6.3' }),
          h('path', { d: 'M20 5v6h-6' })))),
        h('div', { className: 'dsl-toolbar' },
          h('span', { className: 'dsl-meta' },
            state.loading ? '正在读取…' : `${total} 条 · ${formatSize(state.totalBytes)}`),
          h('button', {
            type: 'button',
            className: 'dsl-btn danger',
            disabled: state.busy !== '' || total === 0,
            onClick: () => void empty(),
          }, state.busy === 'empty' ? '清空中…' : '清空回收站')),
        state.error !== '' ? h('div', { className: 'dsl-error' }, state.error) : null,
        h('div', { className: 'dsl-list' },
          state.loading
            ? h('div', { className: 'dsl-empty' }, '正在读取回收站…')
            : total === 0
              ? h('div', { className: 'dsl-empty' },
                '回收站是空的。',
                h('br'),
                '在会话行的「…」菜单里选择“移入回收站”，会话会连同完整日志一起移到这里。')
              : state.entries.map((entry) => h('div', { className: 'dsl-entry', key: entry.id },
                h('div', { className: 'dsl-entry-head' },
                  h('div', { className: 'dsl-entry-title', title: entry.title || entry.sessionId },
                    entry.title || entry.sessionId),
                  h('div', { className: 'dsl-entry-size' }, formatSize(entry.sizeBytes))),
                h('div', { className: 'dsl-entry-meta' },
                  `工作区：${entry.workspace || entry.workspacePath || '（未知）'}`,
                  h('br'),
                  `删除于：${formatTime(entry.deletedAt)}`,
                  h('br'),
                  `会话：${entry.sessionId}`),
                h('div', { className: 'dsl-entry-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dsl-btn',
                    disabled: state.busy !== '',
                    onClick: () => void restore(entry),
                  }, state.busy === `restore:${entry.id}` ? '还原中…' : '还原'),
                  h('button', {
                    type: 'button',
                    className: 'dsl-btn danger',
                    disabled: state.busy !== '',
                    onClick: () => void purge(entry),
                  }, state.busy === `purge:${entry.id}` ? '删除中…' : '彻底删除'))))))
    }

    function apply(ctx) {
      ensureStyle()
      const slots = ctx.get('slots')
      if (slots === undefined) return

      slots.inject('sidebar.workspaces.session.menu.item', () => slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'dsh-session-lifecycle-trash',
        order: 900,
      }, makeMenuAction('trash', ctx)))

      slots.inject('sidebar.workspaces.session.menu.item', () => slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'dsh-session-lifecycle-purge',
        order: 910,
      }, makeMenuAction('purge', ctx)))

      slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 60,
        label: '回收站',
      }, Glyph))

      slots.inject('main', () => slots.register({
        name: 'main',
        key: PANEL_ID,
      }, () => h(TrashPanel, { ctx })))

      // A handoff creates its new session on the host; the client learns the id
      // from this queue and opens it. Polling is cheap (one tiny JSON request).
      const previous = globalThis.__dshSessionLifecycleTimer
      if (previous !== undefined) clearInterval(previous)
      const seen = new Set()
      const poll = async () => {
        if (document.visibilityState === 'hidden') return
        try {
          const next = await api('/pending-open')
          const sessionId = next?.sessionId
          if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
          seen.add(sessionId)
          const uiWorkspace = ctx.get('uiWorkspace')
          if (uiWorkspace !== undefined) {
            try { ctx.get('sessions')?.refreshProjections?.(sessionId) } catch { /* optional */ }
            uiWorkspace.openSession(sessionId)
          }
        } catch { /* host route may not be up yet */ }
      }
      const timer = setInterval(() => { void poll() }, 4000)
      globalThis.__dshSessionLifecycleTimer = timer
      setTimeout(() => { void poll() }, 700)
    }

    exports.name = 'dsh-session-lifecycle'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
