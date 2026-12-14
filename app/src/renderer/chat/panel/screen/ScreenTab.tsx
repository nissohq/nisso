import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ServerRequest } from '../../../../shared/chat'
import type { WorkPlace } from '../../../../shared/screen'
import type { ChatMessage } from '../../model'
import { placeHint, placeTitle } from './places'
import { ApproveCard, PermCard, StepLog, clock, type LogRow } from './ScreenParts'
import { approvalTitle, computerApprovals, lastShot, plannedSteps, screenSteps, stepArgs, stepNote } from './steps'
import { useImages } from './useImages'
import { useCuaStatus, useHold, usePlace } from './useScreen'
import { PlaceGrid } from '../PlaceGrid'
import './screen.css'
import type { RelativeT } from '../../../../shared/i18n/format'
import { useT } from '../../../i18n/I18nProvider'

export interface ScreenTabProps {
  profile: string
  sessionKey: string
  /** The conversation's messages; the step log and the live image come from its `computer_use` tool calls. */
  messages: ChatMessage[]
  /** The conversation's pending server requests; the tab shows the `computer_use` approvals among them. */
  pendingRequests: ServerRequest[]
  /** The same respond the chat's ApprovalCard uses. */
  onRespond(id: string, result: object): Promise<void>
}

const ago = (s: number, tr: RelativeT): string => (s < 60 ? tr('screen.ago.seconds', { n: Math.max(0, s) }) : s < 3600 ? tr('screen.ago.minutes', { n: Math.floor(s / 60) }) : tr('screen.ago.hours', { n: Math.floor(s / 3600) }))

/** The Screen tab (ScreenPanel.dc.html): what the engine does on this Mac, its permissions, approvals and where it may work. */
export function ScreenTab({ profile, sessionKey, messages, pendingRequests, onRespond }: ScreenTabProps) {
  const { t: tr } = useT()
  const { place, error, set: setPlace, clearError } = usePlace(profile)
  const usesComputer = place === 'local' || place === 'auto'
  const { status, checking, recheck } = useCuaStatus(usesComputer)
  const { held, setHeld } = useHold(profile)
  const [shots, setShots] = useState(false)
  const [full, setFull] = useState(false)
  const [busy, setBusy] = useState(false)
  const [answered, setAnswered] = useState<Record<string, 'once' | 'session' | 'always'>>({})
  const [notice, setNotice] = useState<string | null>(null)

  const approvals = useMemo(() => computerApprovals(pendingRequests), [pendingRequests])
  const approval = approvals[0] ?? null
  const steps = useMemo(() => screenSteps(messages, { waiting: !!approval }), [messages, approval])
  const planned = useMemo(() => (steps.length ? plannedSteps(messages) : []), [messages, steps.length])
  const running = messages.some((m) => m.status === 'pending')
  const shot = lastShot(steps)

  // How old the picture is: observed when it changes while the tab is open, else the message's own time.
  const seenAt = useRef<{ path: string; at: number } | null>(null)
  if (shot?.imagePath && seenAt.current?.path !== shot.imagePath) {
    seenAt.current = { path: shot.imagePath, at: seenAt.current ? Date.now() : shot.at || Date.now() }
  }
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!shot) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [shot?.imagePath]) // eslint-disable-line react-hooks/exhaustive-deps

  const since = useRef(new Map<string, number>())
  if (approval && !since.current.has(approval.request.id)) since.current.set(approval.request.id, Date.now())

  useEffect(() => {
    if (!full) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setFull(false)
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [full])

  const thumbs = steps.filter((s) => s.imagePath).slice(-24).map((s) => s.imagePath as string)
  const src = useImages(profile, shot?.imagePath ? [shot.imagePath, ...(shots ? thumbs : [])] : shots ? thumbs : [])

  const needsPerm = usesComputer && !!status && !(status.accessibility && status.screenRecording)
  const label = place ? placeTitle(place) : ''

  const pick = useCallback(
    (p: WorkPlace) => {
      void setPlace(p)
    },
    [setPlace]
  )

  const answer = async (choice: 'once' | 'session' | 'always' | 'deny') => {
    if (!approval) return
    const waiting = [...steps].reverse().find((s) => s.state === 'waiting')
    setBusy(true)
    try {
      await onRespond(approval.request.id, { choice })
      if (waiting && choice !== 'deny') setAnswered((a) => ({ ...a, [waiting.toolCallId]: choice }))
    } catch {
      setNotice(tr('screen.notice.answerFailed'))
    } finally {
      setBusy(false)
    }
  }
  const stop = () => void window.nisso.chatInterrupt(sessionKey).catch(() => setNotice(tr('screen.notice.stopFailed')))
  const take = async () => {
    try {
      await setHeld(true)
      void window.nisso.chatInterrupt(sessionKey).catch(() => {})
    } catch {
      setNotice(tr('screen.notice.takeFailed'))
    }
  }
  const give = () => void setHeld(false).catch(() => setNotice(tr('screen.notice.giveFailed')))

  const rows: LogRow[] = [
    ...steps.map((s): LogRow => ({
      key: s.toolCallId,
      state: s.state,
      text: s.summary,
      note: stepNote(s, answered[s.toolCallId]),
      time: s.state === 'running' || s.state === 'waiting' ? tr('screen.now') : s.at ? clock(s.at) : '',
      image: s.imagePath
    })),
    ...planned.map((t, i): LogRow => ({ key: `plan-${i}`, state: 'next', text: t, note: '', time: '' }))
  ]

  const hasShot = !!shot?.imagePath && usesComputer && !needsPerm
  const age = shot?.imagePath && seenAt.current ? Math.floor((now - seenAt.current.at) / 1000) : 0
  const current = [...steps].reverse().find((s) => s.state === 'running') ?? null
  const view: 'loading' | 'perm' | 'off' | 'browser' | 'idle' | 'live' = place === null ? 'loading' : place === 'off' ? 'off' : place === 'browser' ? 'browser' : needsPerm ? 'perm' : steps.length || approval ? 'live' : 'idle'

  return (
    <div className="scr-root">
      <div className="scr-place">
        <span className="scr-place-label">{tr('screen.placeLabel')}</span>
        <span className="scr-place-hint">{place ? placeHint(place, usesComputer ? status?.osVersion : undefined) : ''}</span>
        {hasShot && (
          <button type="button" className="scr-expand" title={tr('screen.fullTitle')} aria-label={tr('screen.full')} onClick={() => setFull(true)}>
            ⤢
          </button>
        )}
      </div>
      <div className="scr-place-tiles">
        <PlaceGrid compact place={place} onPick={pick} disabled={place === null} />
      </div>
      <div className="scr-body">
        {view === 'perm' && status && (
          <PermCard status={status} checking={checking} label={label} onOpen={(pane) => void window.nisso.screenOpenSettings(pane)} onRecheck={recheck} />
        )}
        {(view === 'off' || view === 'browser') && (
          <>
            <div className="scr-intro">
              <b>{view === 'off' ? tr('screen.intro.offTitle') : tr('screen.intro.browserTitle')}</b>
              <span>
                {view === 'off'
                  ? tr('screen.intro.offText')
                  : tr('screen.intro.browserText')}
              </span>
            </div>
            <span className="scr-note scr-note-block">{tr('screen.intro.defaultNote')}</span>
          </>
        )}
        {view === 'idle' && (
          <div className="scr-intro">
            <b>{tr('screen.intro.idleTitle')}</b>
            <span>{tr('screen.intro.idleText')}</span>
          </div>
        )}
        {view === 'live' && (
          <>
            {hasShot && (
              <div className="scr-shot">
                {src(shot!.imagePath!) ? <img src={src(shot!.imagePath!)} alt={tr('screen.shotAlt')} /> : <span className="scr-shot-wait">{tr('screen.shotLoading')}</span>}
                <span className="scr-shot-pill is-left">
                  <i className={held ? 'is-ok' : approval ? 'is-warn' : running ? 'is-bad' : ''} />
                  {held ? tr('browser.bar.youDrive') : approval ? tr('screen.pill.approval') : running ? tr('screen.pill.live', { ago: ago(age, tr) }) : tr('screen.pill.last', { ago: ago(age, tr) })}
                </span>
                <span className="scr-shot-pill is-right">{tr('screen.pill.viewOnly')}</span>
              </div>
            )}
            {approval ? (
              <ApproveCard
                approval={approval}
                title={approvalTitle(approval.action, stepArgs(messages, steps.find((s) => s.state === 'waiting')?.toolCallId ?? ''))}
                body={approval.foreground ? tr('screen.approve.bodyFront') : tr('screen.approve.bodyBack')}
                since={since.current.get(approval.request.id) ?? now}
                busy={busy}
                onAnswer={(c) => void answer(c)}
              />
            ) : (
              <div className="scr-control">
                <span className={`scr-pill ${held ? 'is-ok' : running ? 'is-blue' : 'is-idle'}`}>
                  <i />
                  {held ? tr('browser.bar.youDrive') : running ? tr('browser.bar.watching') : tr('screen.paused')}
                </span>
                <span className="scr-control-text">
                  {held ? tr('screen.control.held') : current ? tr('screen.control.current', { step: `${current.summary.charAt(0).toLowerCase()}${current.summary.slice(1)}` }) : running ? tr('screen.control.working') : tr('screen.control.idle')}
                </span>
                {held ? (
                  <button type="button" className="scr-btn is-bold" onClick={give}>
                    {tr('browser.handBack')}
                  </button>
                ) : (
                  <button type="button" className="scr-btn is-bold" title={tr('screen.handsOff')} onClick={() => void take()}>
                    {tr('browser.bar.takeOver')}
                  </button>
                )}
                {running && !held && (
                  <button type="button" className="scr-btn-stop" onClick={stop}>
                    {tr('screen.stop')}
                  </button>
                )}
              </div>
            )}
            <div className="scr-log">
              <div className="scr-log-head">
                <b>
                  {tr('screen.steps')} <span>· {rows.length}</span>
                </b>
                <span className="scr-grow" />
                {steps.some((s) => s.imagePath) && (
                  <button type="button" className="scr-link" aria-pressed={shots} onClick={() => setShots((v) => !v)}>
                    {tr('screen.withShots')}
                  </button>
                )}
              </div>
              <StepLog rows={rows} withShots={shots} shotSrc={src} />
            </div>
          </>
        )}
      </div>
      {(error || notice) && (
        <div className="scr-toast is-bad" role="status">
          <span>{error ?? notice}</span>
          <button type="button" className="scr-link" onClick={() => (error ? clearError() : setNotice(null))}>
            {tr('screen.ok')}
          </button>
        </div>
      )}
      {full && shot?.imagePath && src(shot.imagePath) && (
        <div className="scr-full" role="dialog" aria-label={tr('screen.full')} onClick={() => setFull(false)}>
          <img src={src(shot.imagePath)} alt={tr('screen.shotAlt')} />
        </div>
      )}
    </div>
  )
}
