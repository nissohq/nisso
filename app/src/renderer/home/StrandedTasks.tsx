import { useState } from 'react'
import type { StrandedTask } from '../../shared/inbox'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'

type RowState = { done?: string; error?: string; mode?: 'release' | 'reassign'; options?: string[] }

/**
 * The folded "N task is not starting" item, one row per task: open it, hand it to another bot, or let it go.
 * A handled row stays in place with what happened; the next diagnostics poll drops it from the item.
 */
export function StrandedTasks({ tasks, nameOf }: { tasks: StrandedTask[]; nameOf: (profile: string) => string }) {
  const { t: tr } = useT()
  const host = useOptionalPaneHost()
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const keyOf = (t: StrandedTask) => `${t.board}\u0000${t.id}`
  const patch = (t: StrandedTask, p: RowState) => setRows((r) => ({ ...r, [keyOf(t)]: { ...r[keyOf(t)], ...p } }))

  const act = async (t: StrandedTask, fn: () => Promise<unknown>, done: string) => {
    if (busy) return
    setBusy(keyOf(t))
    patch(t, { error: undefined })
    try {
      await fn()
      patch(t, { done, mode: undefined })
    } catch (e) {
      patch(t, { error: errorText(e) })
    } finally {
      setBusy(null)
    }
  }

  const startReassign = async (t: StrandedTask) => {
    patch(t, { mode: 'reassign', error: undefined })
    if (rows[keyOf(t)]?.options) return
    try {
      const names = await window.nisso.assignees(t.board)
      patch(t, { options: names.filter((n) => n && !n.startsWith('.') && n !== t.assignee) })
    } catch (e) {
      patch(t, { error: errorText(e) })
    }
  }

  return (
    <ul className="sr-list" aria-label={tr('home.stranded.listLabel')}>
      {tasks.map((t) => {
        const k = keyOf(t)
        const row = rows[k] ?? {}
        const off = busy !== null || !!row.done
        return (
          <li key={k} className="sr-row">
            <div className="sr-main">
              <span className="sr-title" title={t.title}>{t.title}</span>
              <span className="sr-meta">{[t.assignee ? nameOf(t.assignee) || t.assignee : tr('home.stranded.noAssignee'), t.board].join(' · ')}</span>
            </div>
            {row.done ? (
              <span className="sr-done" role="status">{row.done}</span>
            ) : (
              <div className="sr-actions">
                {host && (
                  <button type="button" className="btn-ghost" onClick={() => host.openTask(t.board, t.id)}>
                    {tr('home.detail.open')}
                  </button>
                )}
                <button type="button" className="btn-ghost" disabled={off} aria-expanded={row.mode === 'reassign'} onClick={() => (row.mode === 'reassign' ? patch(t, { mode: undefined }) : void startReassign(t))}>
                  {tr('home.stranded.reassign')}
                </button>
                <button type="button" className="btn-ghost" disabled={off} aria-expanded={row.mode === 'release'} onClick={() => patch(t, { mode: row.mode === 'release' ? undefined : 'release' })}>
                  {tr('home.stranded.release')}
                </button>
              </div>
            )}
            {!row.done && row.mode === 'release' && (
              <div className="ia-confirm sr-sub" role="group" aria-label={tr('home.stranded.confirmLabel')}>
                <span>{tr('home.stranded.confirmText')}</span>
                <button type="button" className="btn-outline" disabled={off} onClick={() => void act(t, () => window.nisso.updateTask(t.board, t.id, { status: 'archived' }), tr('home.stranded.released'))}>
                  {tr('home.stranded.confirmYes')}
                </button>
                <button type="button" className="ia-link" onClick={() => patch(t, { mode: undefined })}>
                  {tr('common.cancel')}
                </button>
              </div>
            )}
            {!row.done && row.mode === 'reassign' && (
              <div className="sr-sub sr-pick" role="group" aria-label={tr('home.stranded.pickLabel')}>
                {!row.options && !row.error && <span className="muted-line">{tr('home.stranded.loading')}</span>}
                {row.options?.length === 0 && <span className="muted-line">{tr('home.stranded.noOther')}</span>}
                {row.options?.map((n) => (
                  <button key={n} type="button" className="btn-outline" disabled={off} onClick={() => void act(t, () => window.nisso.updateTask(t.board, t.id, { assignee: n }), tr('home.stranded.reassigned', { name: nameOf(n) || n }))}>
                    {nameOf(n) || n}
                  </button>
                ))}
              </div>
            )}
            {row.error && <p className="login-error sr-sub" role="alert">{row.error}</p>}
          </li>
        )
      })}
    </ul>
  )
}
