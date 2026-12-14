import { ChevronDown } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TurnInfo } from '../model'
import { kindOf, topKinds } from '../toolKinds'
import { errorCount, formatClock, formatCost, formatTokens, formatTurnDuration, stepCount } from '../turnFormat'
import { TurnSteps, type TurnStep } from './TurnSteps'
import { useT } from '../../i18n/I18nProvider'

export interface TurnSummaryProps {
  running: boolean
  startedAt?: number
  turn?: TurnInfo
  steps: TurnStep[]
  /** There is something to open (`children`) even without a step: a turn of thinking only. */
  details?: boolean
  /** Replaces the step timeline when the pill opens. */
  children?: React.ReactNode
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function Icons({ steps }: { steps: TurnStep[] }) {
  const kinds = topKinds(steps)
  if (!kinds.length) return null
  return (
    <span className="turn-stack" aria-hidden>
      {kinds.map((k) => {
        const Icon = k.icon
        return (
          <span key={k.kind + k.label} className="turn-ico">
            <Icon size={11} />
          </span>
        )
      })}
    </span>
  )
}

/** The compact work pill under a bot turn; its details open above it, so the pill stays where it was clicked. */
export function TurnSummary({ running, startedAt, turn, steps, details, children }: TurnSummaryProps) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const now = useNow(running)
  const pillRef = useRef<HTMLButtonElement>(null)
  /** Where the pill was when clicked: the card above it must not push it away. */
  const pillTop = useRef<number | null>(null)
  useLayoutEffect(() => {
    const was = pillTop.current
    pillTop.current = null
    const viewport = pillRef.current?.closest('.chat-viewport')
    if (was !== null && viewport && pillRef.current) viewport.scrollTop += pillRef.current.getBoundingClientRect().top - was
  }, [open])
  const toggle = () => {
    pillTop.current = pillRef.current?.getBoundingClientRect().top ?? null
    setOpen((o) => !o)
  }
  const duration = running
    ? null
    : startedAt !== undefined && turn?.endedAt !== undefined
      ? formatTurnDuration(turn.endedAt - startedAt)
      : null
  if (!running && steps.length === 0 && !turn?.endedAt && !details) return null
  const errors = steps.filter((s) => s.isError).length
  const last = steps[steps.length - 1]

  const segs: React.ReactNode[] = []
  if (running) {
    segs.push(
      <span key="run" className="turn-seg">
        <span className="turn-pulse" aria-hidden />
        {startedAt !== undefined ? t('chat.turn.working', { clock: formatClock(now - startedAt) }) : t('chat.turn.workingBare')}
      </span>
    )
    if (last) segs.push(<span key="cur" className="turn-seg turn-current">{kindOf(last.name).label}…</span>)
  } else {
    if (steps.length) segs.push(<span key="n" className="turn-seg">{stepCount(steps.length)}</span>)
    if (duration) segs.push(<span key="d" className="turn-seg">{duration}</span>)
  }
  if (errors > 0)
    segs.push(
      <span key="e" className="turn-seg turn-err">
        <span className="turn-dot" aria-hidden />
        {errorCount(errors)}
      </span>
    )
  if (segs.length === 0 && details) segs.push(<span key="r" className="turn-seg">{t('chat.reasoning')}</span>)
  if (segs.length === 0) return null

  const body = (
    <>
      {steps.length > 0 && <Icons steps={steps} />}
      {segs.map((s, i) => (
        <span key={i} className="turn-segwrap">
          {i > 0 && <span className="turn-sep" aria-hidden>·</span>}
          {s}
        </span>
      ))}
    </>
  )
  const openable = steps.length > 0 || !!details
  const footer: string[] = []
  if (duration) footer.push(t('chat.turn.total', { duration }))
  if (turn?.tokens) footer.push(formatTokens(turn.tokens))
  if (turn?.costUsd) footer.push(formatCost(turn.costUsd))

  return (
    <div className="turn-summary">
      {open && openable && (
        <div className="turn-card">
          {children ?? <TurnSteps steps={steps} />}
          {footer.length > 0 && <div className="turn-foot">{footer.join(' · ')}</div>}
        </div>
      )}
      <div role="status">
        {openable ? (
          <button ref={pillRef} type="button" className="turn-pill" aria-expanded={open} onClick={toggle}>
            {body}
            <ChevronDown size={13} className={`turn-chev${open ? '' : ' is-open'}`} aria-hidden />
          </button>
        ) : (
          <span className="turn-pill is-static">{body}</span>
        )}
      </div>
    </div>
  )
}
