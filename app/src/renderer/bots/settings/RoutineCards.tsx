// Scheduled jobs on the bot page (BotDetail mockup): one card row per routine with ✓/✗, schedule · last · next,
// "Run now", ⋯ (Edit, Open, Delete) and the on/off switch.
import { useEffect, useState } from 'react'
import { adminErrorText } from '../../../shared/admin'
import type { CronJob } from '../../../shared/cron'
import { liveLang, translateLive } from '../../../shared/i18n/errors'
import type { TFunction } from 'i18next'
import { describeCron } from '../../cron/cronExpr'
import { machineText, MOVE_POLL_MS, moveLabelKey, moveTarget } from '../../cron/cronText'
import { cronStatus, errorOf } from '../../cron/cronUtil'
import { ConfirmRow } from '../../manage/ConfirmRow'
import { Btn, Group, Switch } from '../../settings/ui'
import { useNav } from '../../shell/Nav'
import { dayLabel } from '../overview/deriveOverview'

const liveT = translateLive as unknown as TFunction
import { useT } from '../../i18n/I18nProvider'

const secs = (v: number | string | null | undefined): number | null => {
  if (v == null) return null
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : t / 1000
}

/** "Mondays at 8:00 · last Dec 7 · next Dec 14" (a failed last run names its error). */
export function routineLine(j: CronJob, nowMs: number = Date.now()): string {
  const when = j.schedule?.expr ? describeCron(j.schedule.expr, liveT, liveLang()) : j.schedule_display || j.schedule?.display || ''
  const last = secs(j.last_run_at)
  const next = secs(j.next_run_at)
  const err = errorOf(j)
  const parts = [when]
  if (last) parts.push(cronStatus(j) === 'bad' && err ? `${dayLabel(last, nowMs)}: ${err}` : translateLive('bots.row.lastRan', { when: dayLabel(last, nowMs) }))
  // With two machines: which one runs it (or that it is moving); the other machine's job has no next run here.
  const where = machineText(j, liveT)
  if (j.enabled && next) parts.push(translateLive('bots.routine.next', { when: dayLabel(next, nowMs) }))
  if (where) parts.push(where)
  if (!j.enabled) parts.push(translateLive('bots.overview.badge.paused'))
  return parts.filter(Boolean).join(' · ')
}

export function RoutineCards({ jobs, onChanged, onEdit, onNew }: { jobs: CronJob[]; onChanged(): void; onEdit(j: CronJob): void; onNew(): void }) {
  const { t: tr } = useT()
  const nav = useNav()
  const [menu, setMenu] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ id: string; ok: boolean; text: string } | null>(null)
  const [on, setOn] = useState<Record<string, boolean>>({})
  useEffect(() => setOn({}), [jobs])
  // A move on its way: read again until the new home has it (never assumed from here).
  const isMoving = jobs.some((j) => j.moving)
  useEffect(() => {
    if (!isMoving) return
    const timer = setTimeout(onChanged, MOVE_POLL_MS)
    return () => clearTimeout(timer)
  }, [isMoving, jobs, onChanged])

  useEffect(() => {
    if (!menu) return
    const close = (e: MouseEvent) => !(e.target as Element | null)?.closest?.('.bp-rt-menu-wrap') && setMenu(null)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [menu])

  const act = async (j: CronJob, fn: () => Promise<unknown>, okText: string | null, fail: string) => {
    setBusy(j.id)
    setNote(null)
    try {
      await fn()
      if (okText) setNote({ id: j.id, ok: true, text: okText })
      onChanged()
      return true
    } catch (e) {
      setNote({ id: j.id, ok: false, text: adminErrorText(e) ? tr('bots.routine.failWith', { fail, reason: adminErrorText(e) }) : fail })
      return false
    } finally {
      setBusy(null)
    }
  }

  /** Off while on its way; the list is read again also after a failed one (it may have gone through on the other side). */
  const move = async (j: CronJob, to: 'mac' | 'vps') => {
    if (busy === j.id) return
    if (!(await act(j, () => window.nisso.cronMove(j.id, to, j.profile), tr('cron.moved'), tr('cron.err.move')))) onChanged()
  }

  const flip = async (j: CronJob) => {
    const next = !(on[j.id] ?? j.enabled)
    setOn((o) => ({ ...o, [j.id]: next }))
    const ok = await act(j, () => (next ? window.nisso.cronResume(j.id, j.profile) : window.nisso.cronPause(j.id, j.profile)), null, next ? tr('bots.routine.enableFailed') : tr('bots.routine.disableFailed'))
    if (!ok) setOn((o) => ({ ...o, [j.id]: !next }))
  }

  return (
    <Group
      title={tr('bots.wizard.step.routines')}
      desc={tr('bots.routine.menuHint')}
      action={
        <button type="button" className="st-link" onClick={onNew}>
          + {tr('pages.cron.new')}
        </button>
      }
    >
      {jobs.map((j) => {
        const st = cronStatus(j)
        const ran = !!secs(j.last_run_at)
        const name = j.name || j.id
        const to = moveTarget(j)
        return (
          <div key={j.id} className="bp-rt">
            <div className="st-row bp-ov-row">
              <span className={`bp-ov-ico bp-rt-mark${st === 'bad' ? ' is-bad' : ran ? ' is-ok' : ''}`} aria-hidden="true">
                {st === 'bad' ? '✗' : ran ? '✓' : '○'}
              </span>
              <span className="st-row-text">
                <span className="st-row-label">{name}</span>
                <span className="st-row-desc">{routineLine(j)}</span>
              </span>
              <Btn disabled={busy === j.id} onClick={() => void act(j, () => window.nisso.cronTrigger(j.id, j.profile), tr('bots.gateway.started'), tr('bots.routine.startFailed'))}>
                {tr('bots.setupBtn.runNow')}
              </Btn>
              <span className="bp-rt-menu-wrap">
                <Btn label={tr('bots.routine.more', { name })} onClick={() => setMenu(menu === j.id ? null : j.id)}>
                  ⋯
                </Btn>
                {menu === j.id && (
                  <div className="bp-rt-menu" role="menu">
                    <button type="button" role="menuitem" onClick={() => (setMenu(null), onEdit(j))}>
                      {tr('bots.routine.edit')}
                    </button>
                    <button type="button" role="menuitem" onClick={() => (setMenu(null), nav.navigate('cron'))}>
                      {tr('bots.routine.openInCron')}
                    </button>
                    {to && (
                      <button type="button" role="menuitem" disabled={busy === j.id} onClick={() => (setMenu(null), void move(j, to))}>
                        {tr(moveLabelKey(to))}
                      </button>
                    )}
                    <button type="button" role="menuitem" className="is-bad" onClick={() => (setMenu(null), setConfirm(j.id))}>
                      {tr('common.delete')}
                    </button>
                  </div>
                )}
              </span>
              <Switch label={tr('bots.routine.enabled', { name })} checked={on[j.id] ?? j.enabled} disabled={busy === j.id} onChange={() => void flip(j)} />
            </div>
            {confirm === j.id && (
              <ConfirmRow
                text={tr('bots.routine.confirmDelete', { name })}
                onYes={() => {
                  setConfirm(null)
                  void act(j, () => window.nisso.cronDelete(j.id, j.profile), null, tr('bots.routine.deleteFailed'))
                }}
                onNo={() => setConfirm(null)}
              />
            )}
            {note?.id === j.id && (
              <p className={note.ok ? 'st-note' : 'st-note st-note-bad'} role={note.ok ? 'status' : 'alert'}>
                {note.text}
              </p>
            )}
          </div>
        )
      })}
    </Group>
  )
}
