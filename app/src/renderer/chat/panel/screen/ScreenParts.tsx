import { useEffect, useRef, useState } from 'react'
import type { CuaStatus, ScreenStep, WorkPlace } from '../../../../shared/screen'
import { PLACE_ROWS, placeTitle } from './places'
import { actionNoun, type ComputerApproval } from './steps'
import { liveLang } from '../../../../shared/i18n/errors'
import { hhmm } from '../../../cron/dateLabels'
import { useT } from '../../../i18n/I18nProvider'

export const clock = (ms: number): string => hhmm(ms, liveLang())

/** Screen-perm: the two macOS permissions (the TCC grant belongs to CuaDriver). */
export function PermCard({ status, checking, label, onOpen, onRecheck }: { status: CuaStatus; checking: boolean; label: string; onOpen: (pane: 'screen' | 'accessibility') => void; onRecheck: () => void }) {
  const { t } = useT()
  const [details, setDetails] = useState(false)
  const rows = [
    { pane: 'screen' as const, ico: '◐', title: t('screen.perm.recording'), ok: status.screenRecording, desc: t('screen.perm.recordingDesc') },
    { pane: 'accessibility' as const, ico: '♿︎', title: t('screen.perm.accessibility'), ok: status.accessibility, desc: t('screen.perm.accessibilityDesc') }
  ]
  const parts = [t('screen.perm.checked', { time: clock(status.checkedAt) })]
  if (status.osVersion) parts.push(`macOS ${status.osVersion}`)
  if (status.driverVersion) parts.push(`cua-driver ${status.driverVersion}`)
  return (
    <>
      <div className="scr-intro">
        <b>{t('screen.perm.title')}</b>
        <span>
          {t('screen.perm.introBefore', { article: label === t('screen.place.auto.title') ? t('screen.perm.articleVowel') : t('screen.perm.article'), label })}
          <b>CuaDriver</b>
          {t('screen.perm.introAfter')}
        </span>
      </div>
      <div className="scr-card">
        {rows.map((r) => (
          <div key={r.pane} className="scr-perm-row">
            <span className="scr-perm-ico" aria-hidden>
              {r.ico}
            </span>
            <span className="scr-perm-text">
              <span className="scr-perm-title">
                {r.title} <span className={`scr-perm-state ${r.ok ? 'is-ok' : 'is-bad'}`}>· {r.ok ? t('screen.perm.granted') : t('screen.perm.missing')}</span>
              </span>
              <span className="scr-perm-desc">{r.desc}</span>
            </span>
            {r.ok ? (
              <span className="scr-perm-check" aria-label={t('screen.perm.granted')}>
                ✓
              </span>
            ) : (
              <button type="button" className="scr-btn-primary" onClick={() => onOpen(r.pane)}>
                {t('screen.perm.openSettings')}
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="scr-row">
        <button type="button" className="scr-btn" disabled={checking} onClick={onRecheck}>
          {t('screen.perm.recheck')}
        </button>
        <span className="scr-note">{t('screen.perm.noRestart')}</span>
      </div>
      <div className="scr-info">{t('screen.perm.meanwhile')}</div>
      <div className="scr-checked">
        {parts.join(' · ')} ·{' '}
        <button type="button" className="scr-link" aria-expanded={details} onClick={() => setDetails((v) => !v)}>
          {t('screen.perm.details')}
        </button>
        {details && <div className="scr-details">{status.hint ?? t('screen.perm.noDetails')}</div>}
      </div>
    </>
  )
}

/** Screen-approve: the pending computer_use approval, answered through the chat's own respond. */
export function ApproveCard({
  approval, title, body, since, busy, onAnswer
}: {
  approval: ComputerApproval
  title: string
  body: string
  since: number
  busy: boolean
  onAnswer: (choice: 'once' | 'session' | 'always' | 'deny') => void
}) {
  const p = approval.request.params ?? {}
  const allowed: unknown[] | null = Array.isArray(p.choices) && p.choices.length ? p.choices : null
  const { t } = useT()
  const ok = (c: string) => !allowed || allowed.includes(c)
  const [more, setMore] = useState(false)
  return (
    <div className="scr-approve" role="group" aria-label={t('screen.approve.label')}>
      <span className="scr-approve-head">
        <span className="scr-pill is-warn">
          <i />
          {t('screen.approve.waiting')}
        </span>
        <span className="scr-grow" />
        <span className="scr-note">{t('screen.approve.alsoInbox', { time: clock(since) })}</span>
      </span>
      <b className="scr-approve-title">{title}</b>
      <span className="scr-approve-body">{body}</span>
      <span className="scr-approve-btns">
        {ok('once') && (
          <button type="button" className="scr-btn-primary is-tall" disabled={busy} onClick={() => onAnswer('once')}>
            {t('screen.approve.approve')}
          </button>
        )}
        {ok('deny') && (
          <button type="button" className="scr-btn is-tall" disabled={busy} onClick={() => onAnswer('deny')}>
            {t('screen.approve.deny')}
          </button>
        )}
        {ok('always') && (
          <button type="button" className="scr-btn-link" disabled={busy} onClick={() => onAnswer('always')}>
            {t('screen.approve.always')}
          </button>
        )}
        {ok('session') && (
          <span className="scr-more">
            <button type="button" className="scr-btn-icon" aria-label={t('screen.approve.more')} aria-expanded={more} disabled={busy} onClick={() => setMore((v) => !v)}>
              ⋯
            </button>
            {more && (
              <span className="scr-more-menu" role="menu">
                <button type="button" role="menuitem" className="scr-more-item" onClick={() => onAnswer('session')}>
                  {t('screen.approve.session')}
                </button>
              </span>
            )}
          </span>
        )}
      </span>
      {ok('always') && (
        <span className="scr-approve-sub">
          {t(approval.foreground ? 'screen.approve.everywhereFront' : 'screen.approve.everywhereBack', { action: actionNoun(approval.action) })}
        </span>
      )}
    </div>
  )
}

const MARK: Record<ScreenStep['state'] | 'next', string> = { done: '✓', running: '◉', waiting: '▲', error: '✕', next: '○' }

export interface LogRow {
  key: string
  state: ScreenStep['state'] | 'next'
  text: string
  note: string
  time: string
  image?: string
}

/** The step log (Steps · N). */
export function StepLog({ rows, withShots, shotSrc }: { rows: LogRow[]; withShots: boolean; shotSrc: (path: string) => string | undefined }) {
  return (
    <div className="scr-card">
      {rows.map((r) => {
        const src = withShots && r.image ? shotSrc(r.image) : undefined
        return (
          <div key={r.key} className={`scr-step is-${r.state}`}>
            <span className="scr-step-mark" aria-hidden>
              {MARK[r.state]}
            </span>
            <span className="scr-step-text">{r.text}</span>
            {src && <img className="scr-step-thumb" src={src} alt="" />}
            <span className="scr-step-note">{r.note}</span>
            <span className="scr-step-time">{r.time}</span>
          </div>
        )
      })}
    </div>
  )
}

export const labelOf = placeTitle
