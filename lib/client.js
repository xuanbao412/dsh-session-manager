/**
 * dsh-session-manager — browser half.
 *
 * Three entry points, all registered through the shipped slot seams:
 *
 *   - `sidebar.workspaces.session.menu.item` — a "delete" row on the Session
 *     row's "..." menu;
 *   - `sidebar.workspaces.session.row.action` — the same action as a hover
 *     trash button;
 *   - `sidebar.panellist` + `main` — a management page with the recycle bin and
 *     batch cleanup.
 *
 * The dialogs are built from plain DOM (not react-dom) so a missing module in
 * the host's module table cannot take the whole bundle down: only `react` is a
 * hard dependency, and it is used for the slots' components.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-manager',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    /** Where the host half mounted its route. */
    const ROUTE_PREFIX = 'dsh-session-delete'
    /** Panel identity shared by the sidebar row and the main-panel key. */
    const PANEL_ID = 'session-manager'
    /** How long a host request may take before the panel gives up on it. */
    const REQUEST_TIMEOUT_MS = 15000
    /** The host rejects batches larger than this, so the panel chunks its own. */
    const MAX_BATCH = 500

    const ZH = (() => {
      const language = typeof navigator === 'object' && navigator !== null ? navigator.language : undefined
      return typeof language !== 'string' || language.toLowerCase().startsWith('zh')
    })()

    const text = {
      panelLabel: ZH ? '会话管理' : 'Sessions',
      panelTitle: ZH ? '会话管理器' : 'Session manager',
      refresh: ZH ? '刷新' : 'Refresh',
      tabSessions: ZH ? '会话' : 'Sessions',
      tabTrash: ZH ? '回收站' : 'Recycle bin',
      empty: ZH ? '没有会话。' : 'No sessions.',
      trashEmpty: ZH ? '回收站是空的。' : 'The recycle bin is empty.',
      selectAll: ZH ? '全选' : 'Select all',
      selected: ZH ? '已选' : 'Selected',
      deleteSelected: ZH ? '移入回收站' : 'Move to recycle bin',
      restore: ZH ? '恢复' : 'Restore',
      restoreSelected: ZH ? '恢复所选' : 'Restore selected',
      purge: ZH ? '彻底删除' : 'Delete forever',
      purgeSelected: ZH ? '彻底删除所选' : 'Delete selected forever',
      batchRestoreTitle: ZH ? '批量恢复' : 'Restore sessions',
      batchRestoreQuestion: (count) => (ZH
        ? `将把选中的 ${count} 个会话恢复到原来的位置。继续吗？`
        : `Restore the ${count} selected sessions to where they were?`),
      batchPurgeTitle: ZH ? '批量彻底删除' : 'Delete sessions forever',
      batchPurgeQuestion: (count) => (ZH
        ? `将永久删除选中的 ${count} 个会话，无法恢复。确定吗？`
        : `Permanently delete the ${count} selected sessions? This cannot be undone.`),
      partialRestore: (count) => (ZH
        ? `${count} 个会话恢复失败，可以再试一次`
        : `${count} sessions could not be restored; try again`),
      partialPurge: (count) => (ZH
        ? `${count} 项没能删除，可以再试一次`
        : `${count} entries could not be deleted; try again`),
      emptyTrash: ZH ? '清空回收站' : 'Empty recycle bin',
      loading: ZH ? '正在读取…' : 'Loading…',
      lastUsed: ZH ? '最近使用' : 'Last used',
      deletedAt: ZH ? '删除于' : 'Deleted',
      unnamed: ZH ? '未命名会话' : 'Untitled session',
      running: ZH ? '运行中' : 'running',
      batchTitle: ZH ? '批量删除会话' : 'Delete sessions',
      batchQuestion: (count) => (ZH
        ? `将把选中的 ${count} 个会话移入回收站，之后可以恢复。继续吗？`
        : `Move the ${count} selected sessions to the recycle bin? They stay recoverable.`),
      purgeTitle: ZH ? '彻底删除' : 'Delete forever',
      purgeQuestion: (title) => (ZH
        ? `将永久删除回收站中的会话「${title}」，无法恢复。确定吗？`
        : `Permanently delete "${title}" from the recycle bin? This cannot be undone.`),
      emptyTrashTitle: ZH ? '清空回收站' : 'Empty the recycle bin',
      emptyTrashQuestion: ZH
        ? '将永久删除回收站中的全部会话，无法恢复。确定吗？'
        : 'Permanently delete every session in the recycle bin? This cannot be undone.',
      confirm: ZH ? '确定' : 'Confirm',
      cancel: ZH ? '取消' : 'Cancel',
      failed: ZH ? '操作失败：' : 'Failed: ',
      timeout: ZH ? '主机没有响应，请稍后再试。' : 'The host did not answer; try again.',
      // The single-session dialog offers two destinations, each behind its own
      // second confirmation.
      menu: ZH ? '删除会话…' : 'Delete session…',
      rowAction: ZH ? '删除会话' : 'Delete session',
      dialogTitle: ZH ? '删除会话' : 'Delete session',
      dialogQuestion: (title) => (ZH
        ? `会话「${title}」可以移入回收站（之后能恢复），也可以直接永久删除。选哪一种？`
        : `"${title}" can move to the recycle bin (restorable) or be deleted for good. Which one?`),
      trashAction: ZH ? '回收站' : 'Recycle bin',
      purgeAction: ZH ? '删除' : 'Delete',
      againTitle: ZH ? '再确认一次' : 'Confirm once more',
      againQuestion: (title, mode) => (mode === 'purge'
        ? (ZH
          ? `确定永久删除会话「${title}」吗？日志、缓存和登记都会一起删掉，无法恢复。`
          : `Permanently delete "${title}"? Its log, cache and registration go with it; this cannot be undone.`)
        : (ZH
          ? `确定把会话「${title}」移入回收站吗？之后可以在回收站里恢复。`
          : `Move "${title}" to the recycle bin? You can restore it later.`)),
      againNo: ZH ? '否' : 'No',
      againTrashYes: ZH ? '是，移入回收站' : 'Yes, move it',
      againPurgeYes: ZH ? '是，永久删除' : 'Yes, delete forever',
      idLabel: ZH ? '会话 ID' : 'Session ID',
      close: ZH ? '关闭' : 'Close',
      sizes: (bytes) => {
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
      },
      time: (value) => {
        if (typeof value !== 'number' || value <= 0) return '—'
        const date = new Date(value)
        const pad = (n) => String(n).padStart(2, '0')
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
      },
    }

    /**
     * POST one action to the host half and unwrap its envelope.
     * @param action - the path segment after the route prefix.
     * @param body - JSON body.
     * @returns the `value` of a successful response.
     */
    async function post(action, body) {
      const url = new URL(`${ROUTE_PREFIX}/${action}`, document.baseURI)
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      // A host that stops answering used to leave the panel's buttons disabled
      // forever with no way back; the request gives up instead.
      const timer = controller === undefined ? undefined : setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      let response
      try {
        response = await fetch(url.href, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
          credentials: 'same-origin',
          signal: controller?.signal,
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error(text.timeout)
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(response.ok ? 'invalid response' : `HTTP ${response.status}`)
      }
      if (!response.ok || payload?.ok !== true) {
        const message = ZH
          ? payload?.error?.message ?? payload?.error?.messageEn
          : payload?.error?.messageEn ?? payload?.error?.message
        const error = new Error(message ?? `HTTP ${response.status}`)
        error.code = payload?.error?.code
        throw error
      }
      return payload.value
    }

    /** Sample the page background so the overlay picks readable colors. */
    function palette() {
      const probe = typeof document === 'object' ? document.body ?? document.documentElement : undefined
      let dark = true
      try {
        const color = window.getComputedStyle?.(probe)?.backgroundColor ?? ''
        const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color)
        if (match !== null) {
          const luminance = (Number(match[1]) * 299 + Number(match[2]) * 587 + Number(match[3]) * 114) / 1000
          dark = luminance < 128
        }
      } catch {
        // Keep the dark default.
      }
      return {
        overlay: 'rgba(8, 10, 14, 0.55)',
        surface: dark ? '#20242c' : '#ffffff',
        text: dark ? '#e8eaee' : '#1c1f24',
        muted: dark ? '#9aa3b0' : '#5d6672',
        border: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,20,30,0.12)',
        field: dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,20,30,0.05)',
        danger: '#e5484d',
        ghost: dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,20,30,0.06)',
      }
    }

    /**
     * One DOM element.
     * @param tag - tag name.
     * @param props - attribute map (`style` takes an object).
     * @param children - child nodes or text.
     * @returns the element.
     */
    function element(tag, props, children) {
      const node = document.createElement(tag)
      for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null) continue
        if (key === 'style' && typeof value === 'object') Object.assign(node.style, value)
        else if (key === 'text') node.textContent = value
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
        else node.setAttribute(key, value)
      }
      for (const child of Array.isArray(children) ? children : children === undefined ? [] : [children]) {
        // Optional children arrive as null/undefined/false: skip them rather than
        // rendering their string form.
        if (child === null || child === undefined || child === false) continue
        node.append(child instanceof Node ? child : document.createTextNode(String(child)))
      }
      return node
    }

    /** True while any dialog of this plugin is on screen. */
    let openDialog = false
    /** The overlay of that dialog, so a blocked click can at least focus it. */
    let openDialogRoot

    /** The `uiWorkspace` service, or undefined on a shell that lacks it. */
    function workspaceService() {
      try {
        return pluginContext?.get?.('uiWorkspace') ?? undefined
      } catch {
        return undefined
      }
    }

    /**
     * One modal built from plain DOM, shared by every prompt in this plugin:
     * a button answers with its value, Escape or a click on the overlay
     * dismisses with `dismiss`.
     * @param options - `{ title, question, detail, buttons, layered, dismiss }`.
     * @returns the answered value, or `dismiss`.
     */
    function modal(options) {
      return new Promise((resolve) => {
        const colors = palette()
        let settled = false
        const overlay = element('div', {
          'data-dsm-overlay': '1',
          style: {
            position: 'fixed', inset: '0', zIndex: options.layered === true ? '3001' : '3000',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: colors.overlay, padding: '24px',
          },
        })
        const settle = (value) => {
          if (settled) return
          settled = true
          document.removeEventListener('keydown', onKeyDown, true)
          overlay.remove()
          openDialog = false
          if (openDialogRoot === overlay) openDialogRoot = undefined
          resolve(value)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          settle(options.dismiss)
        }
        let primary
        const buttons = (options.buttons ?? []).map((button) => {
          const node = element('button', {
            type: 'button',
            ...(button.primary === true ? { 'data-dsm-primary': '1' } : {}),
            style: {
              padding: '6px 14px', borderRadius: '8px', cursor: 'pointer',
              fontWeight: button.primary === true || button.danger === true ? '600' : '400',
              background: button.danger === true ? colors.danger : button.primary === true ? colors.text : colors.ghost,
              color: button.danger === true ? '#fff' : button.primary === true ? colors.surface : colors.text,
              border: button.danger === true || button.primary === true ? 'none' : `1px solid ${colors.border}`,
            },
            text: button.label,
            onclick: () => settle(button.value),
          })
          if (button.primary === true) primary = node
          return node
        })
        const panel = element('div', {
          role: options.layered === true ? 'alertdialog' : 'dialog',
          'aria-modal': 'true',
          'aria-label': options.title,
          style: {
            width: 'min(440px, calc(100vw - 48px))',
            background: colors.surface, color: colors.text,
            border: `1px solid ${colors.border}`, borderRadius: '12px',
            boxShadow: '0 18px 40px rgba(0,0,0,0.35)',
            font: '13px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif',
            overflow: 'hidden',
          },
        }, [
          element('div', {
            style: { padding: '16px 18px 8px', fontWeight: '600', fontSize: '15px' },
            text: options.title,
          }),
          element('div', {
            style: { padding: '0 18px 14px', color: colors.muted },
            text: typeof options.question === 'function' ? options.question() : options.question,
          }),
          options.detail === undefined ? null : element('div', {
            style: {
              margin: '0 18px 14px', padding: '8px 10px', borderRadius: '8px',
              background: colors.field, color: colors.text, fontFamily: 'ui-monospace, monospace', fontSize: '12px',
              wordBreak: 'break-all',
            },
            text: options.detail,
          }),
          element('div', {
            style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '12px 18px 16px', borderTop: `1px solid ${colors.border}` },
          }, buttons),
        ])
        overlay.append(panel)
        overlay.addEventListener('click', (event) => { if (event.target === overlay) settle(options.dismiss) })
        openDialog = true
        openDialogRoot = overlay
        document.addEventListener('keydown', onKeyDown, true)
        document.body.append(overlay)
        ;(primary ?? buttons[0])?.focus?.()
      })
    }

    /**
     * A modal confirmation built from plain DOM. Resolves false on cancel.
     * @param options - `{ title, question, confirmLabel, detail, danger, layered }`.
     * @returns whether the user confirmed.
     */
    function askConfirm(options) {
      return modal({
        title: options.title,
        question: options.question,
        detail: options.detail,
        layered: options.layered,
        dismiss: false,
        buttons: [
          { label: options.cancelLabel ?? text.cancel, value: false },
          {
            label: options.confirmLabel ?? text.confirm,
            value: true,
            primary: true,
            danger: options.danger !== false,
          },
        ],
      })
    }

    /**
     * A modal choice built from plain DOM: one footer button per option.
     * @param options - `{ title, question, detail, choices: [{ label, value, danger }] }`.
     * @returns the chosen value, or `null` when dismissed.
     */
    function askChoice(options) {
      return modal({
        title: options.title,
        question: options.question,
        detail: options.detail,
        dismiss: null,
        buttons: options.choices.map((choice) => ({
          label: choice.label,
          value: choice.value,
          danger: choice.danger === true,
          primary: choice.primary === true,
        })),
      })
    }

    /** Ask the client store to re-read the Session list. */
    function refreshSessions() {
      for (const name of ['sessions', 'session', 'sessionController']) {
        try {
          const store = pluginContext?.get?.(name)
          const refresh = store?.refresh ?? store?.refreshList
          if (typeof refresh === 'function') { refresh.call(store); return }
        } catch {
          // Try the next name.
        }
      }
      try {
        window.dispatchEvent(new CustomEvent('dsh-session-manager/refresh'))
      } catch {
        // Nothing else to do.
      }
    }

    /**
     * The id of the Session the main view is showing, when the shell exposes it.
     *
     * Two readers cover the shells in use: the navigation selection store and
     * the main view's own reference. An unreadable id is "unknown", and an
     * unknown id never changes the view.
     * @returns the Session id, or undefined.
     */
    function openSessionId() {
      const workspace = workspaceService()
      if (workspace === undefined || workspace === null) return undefined
      const readers = [
        () => workspace.selection?.getSnapshot?.()?.sessionId,
        () => workspace.mainReference?.sessionId,
      ]
      for (const read of readers) {
        try {
          const value = read()
          if (typeof value === 'string' && value !== '') return value
        } catch {
          // The next reader may still answer.
        }
      }
      return undefined
    }

    /**
     * Leave the main view when the Session on screen was just deleted.
     *
     * The Host keeps a deleted Session resident and only marks it `removed`:
     * its composer locks to "Session unavailable" while the pane stays put, and
     * the shell clears the pane for *archived* Sessions only. Closing it here
     * matches what `archiveSession` does, so the panel falls back to the
     * new-Session page instead of staying dead until another row is opened.
     * @param deletedIds - the ids the deletion really removed.
     */
    function leaveDeletedSession(deletedIds) {
      if (!Array.isArray(deletedIds) || deletedIds.length === 0) return
      const open = openSessionId()
      if (open === undefined || !deletedIds.includes(open)) return
      const workspace = workspaceService()
      if (workspace === undefined || workspace === null) return
      try {
        if (typeof workspace.clearMain === 'function') workspace.clearMain()
        else workspace.startSession?.()
      } catch {
        // A shell with neither method keeps the old behaviour.
      }
    }

    /**
     * Delete one Session through the chooser dialog: pick the destination, then
     * confirm it once more. Used by the menu row, the hover button and the panel.
     * @param sessionId - the Session id.
     * @param displayTitle - the row's title.
     */
    async function askDelete(sessionId, displayTitle) {
      if (openDialog) {
        // A second click while a dialog is up is not ignored silently: the open
        // dialog takes focus so the user sees why nothing else happened.
        try {
          openDialogRoot?.querySelector?.('[data-dsm-primary="1"]')?.focus?.()
        } catch {
          // Focus is a courtesy, not a requirement.
        }
        return
      }
      const title = displayTitle === undefined || displayTitle === '' ? text.unnamed : displayTitle
      const mode = await askChoice({
        title: text.dialogTitle,
        question: text.dialogQuestion(title),
        detail: `${text.idLabel}: ${sessionId}`,
        choices: [
          { label: text.cancel, value: null },
          { label: text.trashAction, value: 'trash' },
          { label: text.purgeAction, value: 'purge', danger: true },
        ],
      })
      if (mode === null || mode === undefined) return
      if (!(await askConfirm({
        title: text.againTitle,
        question: text.againQuestion(title, mode),
        confirmLabel: mode === 'purge' ? text.againPurgeYes : text.againTrashYes,
        cancelLabel: text.againNo,
        danger: true,
        layered: true,
      }))) return
      try {
        await post('delete', { sessionId, mode })
        // Deleting the Session being viewed leaves a dead pane behind, so the
        // view leaves it in the same step.
        leaveDeletedSession([sessionId])
        refreshSessions()
      } catch (error) {
        await askConfirm({
          title: text.failed,
          question: error instanceof Error ? error.message : String(error),
          confirmLabel: text.close,
          danger: false,
        })
      }
    }

    /** Styles for the hover button (the panel styles itself inline). */
    const ROW_ACTION_CLASS = 'dsh-session-manager-row-action'
    const STYLE_ID = 'dsh-session-manager-styles'
    const DANGER_COLOR = '#e5484d'

    function ensureStyles() {
      if (typeof document !== 'object' || document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
.${ROW_ACTION_CLASS} { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: none; border-radius: 6px; background: transparent; color: inherit; cursor: pointer; opacity: 0.75; }
.${ROW_ACTION_CLASS}:hover { opacity: 1; background: rgba(229, 72, 77, 0.16); color: ${DANGER_COLOR}; }
.${ROW_ACTION_CLASS}:focus-visible { outline: 2px solid ${DANGER_COLOR}; outline-offset: 1px; }
.dsm-panel { display: flex; flex-direction: column; gap: 12px; padding: 20px 22px; height: 100%; box-sizing: border-box; font: 13px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; color: inherit; }
.dsm-header { display: flex; align-items: center; gap: 10px; }
.dsm-title { font-size: 16px; font-weight: 600; }
.dsm-tabs { display: flex; gap: 6px; border-bottom: 1px solid rgba(127, 127, 127, 0.25); }
.dsm-tab { padding: 6px 12px; border: none; background: transparent; color: inherit; opacity: 0.7; cursor: pointer; border-radius: 8px 8px 0 0; }
.dsm-tab[data-active="1"] { opacity: 1; font-weight: 600; box-shadow: inset 0 -2px 0 currentColor; }
.dsm-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsm-button { padding: 5px 12px; border-radius: 8px; border: 1px solid rgba(127, 127, 127, 0.3); background: transparent; color: inherit; cursor: pointer; }
.dsm-button:hover { background: rgba(127, 127, 127, 0.12); }
.dsm-button[disabled] { opacity: 0.45; cursor: default; }
.dsm-button[data-danger="1"] { border-color: rgba(229, 72, 77, 0.5); color: ${DANGER_COLOR}; }
.dsm-list { flex: 1; min-height: 0; overflow: auto; border: 1px solid rgba(127, 127, 127, 0.22); border-radius: 10px; }
.dsm-row { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid rgba(127, 127, 127, 0.14); }
.dsm-row:last-child { border-bottom: none; }
.dsm-row:hover { background: rgba(127, 127, 127, 0.08); }
.dsm-row-main { flex: 1; min-width: 0; }
.dsm-row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsm-row-meta { font-size: 12px; opacity: 0.6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsm-tag { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: rgba(127, 127, 127, 0.18); }
.dsm-empty { padding: 28px; text-align: center; opacity: 0.6; }
.dsm-error { color: ${DANGER_COLOR}; }
`
      document.head?.append(style)
    }

    /** The panel's data hook: sessions + recycle bin, with a manual refresh. */
    function useManagerData() {
      const [state, setState] = React.useState({ loaded: false, refreshing: false, sessions: [], trash: [], error: undefined })
      const load = React.useCallback(() => {
        let cancelled = false
        // A reload keeps the rows on screen: switching to a loading phase
        // unmounted the tabs, which wiped the selection and the error text the
        // caller had just set (a partial batch failure never reached the DOM).
        setState((previous) => ({ ...previous, refreshing: true, error: undefined }))
        post('list')
          .then((value) => {
            if (cancelled) return
            setState({ loaded: true, refreshing: false, sessions: value?.sessions ?? [], trash: value?.trash ?? [], error: undefined })
          })
          .catch((error) => {
            if (cancelled) return
            setState((previous) => ({
              ...previous,
              refreshing: false,
              error: error instanceof Error ? error.message : String(error),
            }))
          })
        return () => { cancelled = true }
      }, [])
      React.useEffect(() => load(), [load])
      return [state, load]
    }

    /** One Session row in the management list. */
    function SessionRow({ entry, checked, onToggle }) {
      const meta = []
      if (entry.workspacePath) meta.push(entry.workspacePath)
      meta.push(`${text.lastUsed}: ${text.time(entry.lastUsedAt)}`)
      return h('label', { className: 'dsm-row' }, [
        h('input', {
          key: 'box',
          type: 'checkbox',
          checked,
          onChange: () => onToggle(entry.sessionId),
        }),
        h('span', { key: 'main', className: 'dsm-row-main' }, [
          h('span', { key: 'title', className: 'dsm-row-title' },
            entry.title ?? `${text.unnamed} · ${entry.sessionId.slice(-8)}`),
          h('span', { key: 'meta', className: 'dsm-row-meta', title: entry.directory }, meta.join('  ·  ')),
        ]),
        entry.running ? h('span', { key: 'run', className: 'dsm-tag' }, text.running) : null,
        entry.archived ? h('span', { key: 'arch', className: 'dsm-tag' }, ZH ? '已归档' : 'archived') : null,
      ])
    }

    /**
     * Selection over a snapshot list. Ids that are no longer in the snapshot are
     * dropped, so a refresh can never leave a stale id queued for a batch.
     * @param ids - the ids the current snapshot offers.
     * @returns the selection controls.
     */
    function useSelection(ids) {
      const [chosen, setChosen] = React.useState([])
      // A Set keeps the row checks O(1): the sidebar can hold hundreds of rows
      // and `includes` made every render quadratic.
      const available = new Set(ids)
      const selected = chosen.filter((id) => available.has(id))
      const selectedSet = new Set(selected)
      const allSelected = ids.length > 0 && selected.length === ids.length
      return {
        selected,
        selectedSet,
        allSelected,
        toggle: (sessionId) => setChosen((previous) => previous.includes(sessionId)
          ? previous.filter((id) => id !== sessionId)
          : [...previous, sessionId]),
        toggleAll: () => setChosen(allSelected ? [] : ids),
        clear: () => setChosen([]),
      }
    }

    /**
     * Send one batch action in host-sized chunks.
     *
     * A chunk that throws stops the run but still reports what earlier chunks
     * covered: those ids really were deleted, and the caller has to know so the
     * view can leave them.
     * @param action - the batch action name.
     * @param ids - the ids to send.
     * @returns `{ failed, attempted, error }`.
     */
    async function sendBatches(action, ids) {
      const failed = []
      const attempted = []
      let error
      for (let index = 0; index < ids.length; index += MAX_BATCH) {
        const chunk = ids.slice(index, index + MAX_BATCH)
        try {
          const value = await post(action, { sessionIds: chunk })
          attempted.push(...chunk)
          if (Array.isArray(value?.failed)) failed.push(...value.failed)
        } catch (caught) {
          error = caught
          break
        }
      }
      return { failed, attempted, error }
    }

    /**
     * The busy/error state both tabs share: one action at a time, with the
     * failure text rendered under the toolbar.
     * @returns `{ busy, error, setError, run }`.
     */
    function useAction() {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)
      const run = React.useCallback(async (body) => {
        setBusy(true)
        setError(undefined)
        try {
          await body()
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally {
          setBusy(false)
        }
      }, [])
      return { busy, error, setError, run }
    }

    /** The select-all box plus the running count, shared by both tabs. */
    function SelectionBar({ selection, count }) {
      return [
        h('label', { key: 'all', style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [
          h('input', {
            key: 'box',
            type: 'checkbox',
            checked: selection.allSelected,
            onChange: selection.toggleAll,
          }),
          text.selectAll,
        ]),
        h('span', { key: 'count', style: { opacity: 0.7 } }, count),
        h('span', { key: 'spacer', style: { flex: 1 } }),
      ]
    }

    /** The Sessions tab: selection + batch move to the recycle bin. */
    function SessionsTab({ data, reload }) {
      const allIds = data.sessions.map((entry) => entry.sessionId)
      const selection = useSelection(allIds)
      const { busy, error, setError, run } = useAction()
      const submit = async () => {
        const ids = selection.selected
        if (ids.length === 0 || busy) return
        const confirmed = await askConfirm({
          title: text.batchTitle,
          question: text.batchQuestion(ids.length),
          confirmLabel: text.deleteSelected,
          danger: false,
        })
        if (!confirmed) return
        selection.clear()
        await run(async () => {
          const outcome = await sendBatches('delete-batch', ids)
          const failedIds = new Set(outcome.failed.map((entry) => entry.sessionId))
          // Even when a later chunk failed, the ids the host did delete have to
          // leave the view: a deleted Session left on screen keeps a dead pane.
          leaveDeletedSession(outcome.attempted.filter((id) => !failedIds.has(id)))
          if (outcome.error !== undefined) throw outcome.error
          refreshSessions()
          if (outcome.failed.length > 0) {
            setError(`${outcome.failed.length} / ${ids.length} ${ZH ? '个会话删除失败' : 'sessions failed'}: ${outcome.failed[0].message ?? outcome.failed[0].code}`)
          }
          reload()
        })
      }
      return h(React.Fragment, null, [
        h('div', { key: 'bar', className: 'dsm-toolbar' }, [
          ...SelectionBar({ selection, count: `${text.selected} ${selection.selected.length}` }),
          h('button', {
            key: 'go',
            type: 'button',
            className: 'dsm-button',
            'data-danger': '1',
            disabled: selection.selected.length === 0 || busy,
            onClick: submit,
          }, busy ? text.loading : `${text.deleteSelected} (${selection.selected.length})`),
        ]),
        error === undefined ? null : h('div', { key: 'err', className: 'dsm-error' }, error),
        h('div', { key: 'list', className: 'dsm-list' }, data.sessions.length === 0
          ? h('div', { className: 'dsm-empty' }, text.empty)
          : data.sessions.map((entry) => h(SessionRow, {
            key: entry.sessionId,
            entry,
            checked: selection.selectedSet.has(entry.sessionId),
            onToggle: selection.toggle,
          }))),
      ])
    }

    /** The Recycle-bin tab: select, restore, purge, empty. */
    function TrashTab({ data, reload }) {
      const allIds = data.trash.map((entry) => entry.sessionId)
      const selection = useSelection(allIds)
      const { busy, error, setError, run } = useAction()
      const submit = async (action) => {
        const ids = selection.selected
        if (ids.length === 0 || busy) return
        const restore = action === 'restore-batch'
        const confirmed = await askConfirm({
          title: restore ? text.batchRestoreTitle : text.batchPurgeTitle,
          question: restore ? text.batchRestoreQuestion(ids.length) : text.batchPurgeQuestion(ids.length),
          confirmLabel: restore ? text.restoreSelected : text.purgeSelected,
          danger: !restore,
        })
        if (!confirmed) return
        selection.clear()
        await run(async () => {
          const outcome = await sendBatches(action, ids)
          if (outcome.error !== undefined) throw outcome.error
          // A restore puts rows back in the sidebar; nothing tells the shell to
          // re-read them, so ask it explicitly.
          if (restore) refreshSessions()
          if (outcome.failed.length > 0) {
            setError(restore ? text.partialRestore(outcome.failed.length) : text.partialPurge(outcome.failed.length))
          }
          reload()
        })
      }
      const runOne = async (action, sessionId, confirmOptions) => {
        if (busy) return
        if (confirmOptions !== undefined && !(await askConfirm(confirmOptions))) return
        await run(async () => {
          const value = await post(action, sessionId === undefined ? {} : { sessionId })
          refreshSessions()
          if (action === 'empty-trash' && Array.isArray(value?.failed) && value.failed.length > 0) {
            setError(text.partialPurge(value.failed.length))
          }
          reload()
        })
      }
      return h(React.Fragment, null, [
        h('div', { key: 'bar', className: 'dsm-toolbar' }, [
          ...SelectionBar({
            selection,
            count: `${text.selected} ${selection.selected.length} / ${data.trash.length} ${ZH ? '项' : 'items'}`,
          }),
          h('button', {
            key: 'restore-selected',
            type: 'button',
            className: 'dsm-button',
            disabled: selection.selected.length === 0 || busy,
            onClick: () => submit('restore-batch'),
          }, `${text.restoreSelected} (${selection.selected.length})`),
          h('button', {
            key: 'purge-selected',
            type: 'button',
            className: 'dsm-button',
            'data-danger': '1',
            disabled: selection.selected.length === 0 || busy,
            onClick: () => submit('purge-batch'),
          }, `${text.purgeSelected} (${selection.selected.length})`),
          h('button', {
            key: 'empty',
            type: 'button',
            className: 'dsm-button',
            'data-danger': '1',
            disabled: data.trash.length === 0 || busy,
            onClick: () => runOne('empty-trash', undefined, {
              title: text.emptyTrashTitle,
              question: text.emptyTrashQuestion,
              confirmLabel: text.emptyTrash,
              danger: true,
            }),
          }, text.emptyTrash),
        ]),
        error === undefined ? null : h('div', { key: 'err', className: 'dsm-error' }, error),
        h('div', { key: 'list', className: 'dsm-list' }, data.trash.length === 0
          ? h('div', { className: 'dsm-empty' }, text.trashEmpty)
          : data.trash.map((entry) => h('div', { key: entry.sessionId, className: 'dsm-row' }, [
            h('input', {
              key: 'check',
              type: 'checkbox',
              checked: selection.selectedSet.has(entry.sessionId),
              onChange: () => selection.toggle(entry.sessionId),
              'aria-label': `${text.selected} ${entry.title ?? entry.sessionId}`,
            }),
            h('span', { key: 'main', className: 'dsm-row-main' }, [
              h('span', { key: 'title', className: 'dsm-row-title' },
                entry.title ?? `${text.unnamed} · ${entry.sessionId.slice(-8)}`),
              h('span', { key: 'meta', className: 'dsm-row-meta' },
                [text.deletedAt + ': ' + text.time(entry.deletedAt), text.sizes(entry.sizeBytes ?? 0)].join('  ·  ')),
            ]),
            h('button', {
              key: 'restore',
              type: 'button',
              className: 'dsm-button',
              disabled: busy,
              onClick: () => runOne('restore', entry.sessionId),
            }, text.restore),
            h('button', {
              key: 'purge',
              type: 'button',
              className: 'dsm-button',
              'data-danger': '1',
              disabled: busy,
              onClick: () => runOne('purge', entry.sessionId, {
                title: text.purgeTitle,
                question: text.purgeQuestion(entry.title ?? entry.sessionId),
                confirmLabel: text.purge,
                danger: true,
              }),
            }, text.purge),
          ]))),
      ])
    }

    /** The management page: two tabs over one fetched snapshot. */
    function ManagerPanel() {
      ensureStyles()
      const [data, reload] = useManagerData()
      const [tab, setTab] = React.useState('sessions')
      return h('div', { className: 'dsm-panel' }, [
        h('div', { key: 'head', className: 'dsm-header' }, [
          h('span', { key: 'title', className: 'dsm-title' }, text.panelTitle),
          h('span', { key: 'spacer', style: { flex: 1 } }),
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'dsm-button',
            disabled: data.refreshing,
            onClick: reload,
          }, data.refreshing ? text.loading : text.refresh),
        ]),
        h('div', { key: 'tabs', className: 'dsm-tabs' }, [
          h('button', {
            key: 'sessions',
            type: 'button',
            className: 'dsm-tab',
            'data-active': tab === 'sessions' ? '1' : '0',
            onClick: () => setTab('sessions'),
          }, `${text.tabSessions} (${data.sessions.length})`),
          h('button', {
            key: 'trash',
            type: 'button',
            className: 'dsm-tab',
            'data-active': tab === 'trash' ? '1' : '0',
            onClick: () => setTab('trash'),
          }, `${text.tabTrash} (${data.trash.length})`),
        ]),
        data.error === undefined ? null : h('div', { key: 'err', className: 'dsm-error' }, text.failed + data.error),
        data.loaded === false
          ? h('div', { key: 'loading', className: 'dsm-empty' }, text.loading)
          : tab === 'sessions'
            ? h(SessionsTab, { key: 'st', data, reload })
            : h(TrashTab, { key: 'tt', data, reload }),
      ])
    }

    /** The sidebar row's icon. */
    function ManagerIcon(owner) {
      const size = owner?.size ?? 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        'aria-hidden': 'true',
        focusable: 'false',
      }, [
        h('rect', { key: 'a', x: 2.5, y: 3, width: 11, height: 10.5, rx: 2 }),
        h('path', { key: 'b', d: 'M2.5 6.5h11' }),
        h('path', { key: 'c', d: 'M6.5 9h3' }),
      ])
    }

    /** The trash glyph for the hover button. */
    function TrashGlyph({ size = 14 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        'aria-hidden': 'true',
        focusable: 'false',
      }, [
        h('path', { key: 'lid', d: 'M2.5 4.5h11' }),
        h('path', { key: 'handle', d: 'M6 4.5V3.2h4v1.3' }),
        h('path', { key: 'body', d: 'M4 4.5l.7 8.2h6.6L12 4.5' }),
        h('path', { key: 'line', d: 'M6.6 6.8v3.6M9.4 6.8v3.6' }),
      ])
    }

    /** The "..." menu row. */
    function DeleteMenuItem({ sessionId, displayTitle, useMenuOpenState }) {
      const setMenuOpen = typeof useMenuOpenState === 'function' ? useMenuOpenState()[1] : undefined
      return h('button', {
        type: 'button',
        role: 'menuitem',
        style: {
          display: 'flex', width: '100%', alignItems: 'center', gap: '8px',
          padding: '6px 10px', border: 'none', borderRadius: '6px',
          background: 'transparent', color: 'inherit', textAlign: 'left', cursor: 'pointer',
        },
        onClick: () => {
          setMenuOpen?.(false)
          askDelete(sessionId, displayTitle).catch(() => {})
        },
      }, [
        h('span', { key: 'glyph', style: { display: 'inline-flex', color: DANGER_COLOR } }, h(TrashGlyph, { size: 14 })),
        h('span', { key: 'label' }, text.menu),
      ])
    }

    /** The hover trash button on a Session row. */
    function DeleteRowAction({ sessionId, displayTitle }) {
      return h('button', {
        type: 'button',
        className: ROW_ACTION_CLASS,
        'aria-label': text.rowAction,
        title: text.rowAction,
        onClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          askDelete(sessionId, displayTitle).catch(() => {})
        },
      }, h(TrashGlyph, { size: 14 }))
    }

    /** Set by apply so refresh can reach services. */
    let pluginContext

    const inject = ['slots']

    /**
     * Add one slot contribution, either immediately or when the host reveals the
     * slot; both paths used to be an inline try/catch at every call site.
     * @param ctx - the plugin context.
     * @param name - the slot name.
     * @param register - the contribution to add.
     */
    function contribute(ctx, name, register) {
      try {
        ctx.slots.inject(name, register)
      } catch {
        register()
      }
    }

    /**
     * Mount the actions and the management panel.
     * @param ctx - the plugin context.
     */
    function apply(ctx) {
      pluginContext = ctx
      ensureStyles()
      const registerMenu = () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'session-manager.menu',
        order: 550,
        inject: () => ({}),
      }, DeleteMenuItem)
      const registerRow = () => ctx.slots.register({
        name: 'sidebar.workspaces.session.row.action',
        id: 'session-manager.row',
        order: 300,
        inject: () => ({}),
      }, DeleteRowAction)
      const registerPanel = () => {
        try {
          ctx.slots.register({ name: 'main', key: PANEL_ID }, ManagerPanel)
        } catch {
          // Older hosts may not declare the keyed slot yet.
        }
        try {
          ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 60,
            label: () => text.panelLabel,
          }, ManagerIcon)
        } catch {
          // Likewise for the navigation list.
        }
      }
      contribute(ctx, 'sidebar.workspaces.session.menu.item', registerMenu)
      contribute(ctx, 'sidebar.workspaces.session.row.action', registerRow)
      contribute(ctx, 'sidebar.panellist', registerPanel)
    }

    return {
      apply,
      inject,
      /** Exposed for the offline smoke harness only. */
      internals: { ManagerPanel, ManagerIcon, SessionsTab, TrashTab, askConfirm, openSessionId, leaveDeletedSession },
    }
  },
})
