import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import '../bots/create/bot-create.css'
import './onboarding.css'
import { useT } from '../i18n/I18nProvider'
import { ImportProgress } from '../importer/ImportProgress'
import { EngineFooter } from './EngineFooter'
import { STEP_TITLE_KEYS, type StepProps } from './types'

interface FrameProps {
  p: StepProps
  children: ReactNode
  /** Omitted: no Next button (the step advances itself). */
  onNext?: () => void
  nextDisabled?: boolean
  nextLabel?: string
  /** Extra buttons left of Next (e.g. Skip). */
  actions?: ReactNode
  /** A line under the title. */
  sub?: string
}

/** The wizard's window: step rail, title with `n / total`, the step, Back/Next and the engine footer. */
export function Frame({ p, children, onNext, nextDisabled, nextLabel, actions, sub }: FrameProps) {
  const { t } = useT()
  const { state } = p
  const index = Math.max(0, state.steps.indexOf(state.step))
  const heading = useRef<HTMLHeadingElement>(null)
  // M1: a new step starts reading at its title (the step remounts, focus would fall back to <body>).
  useEffect(() => heading.current?.focus(), [])
  const onKeyDown = (e: KeyboardEvent) => {
    // Escape = Back (a dialog inside the step handles its own Escape first).
    if (e.key !== 'Escape' || e.defaultPrevented || index === 0 || p.busy) return
    e.preventDefault()
    p.back()
  }
  return (
    <div className="ob-root" onKeyDown={onKeyDown}>
      <div className="ob-card">
        <nav className="bc-rail" aria-label={t('onboarding.title')}>
          <div className="ob-rail-title">{t('onboarding.title')}</div>
          {state.steps.map((s, i) => (
            <div key={s} className={`bc-step${i === index ? ' is-current' : ''}${i < index ? ' is-done' : ''}`} aria-current={i === index ? 'step' : undefined}>
              <span className="bc-step-n">{i + 1}</span>
              <span className="bc-step-text">
                <span className="bc-step-label">{t(STEP_TITLE_KEYS[s])}</span>
              </span>
            </div>
          ))}
        </nav>
        <div className="bc-main">
          <div className="bc-head">
            <div className="bc-head-text">
              <span className="ob-count">{t('onboarding.stepOf', { n: index + 1, total: state.steps.length })}</span>
              <h1 className="bc-title ob-heading" ref={heading} tabIndex={-1}>{t(STEP_TITLE_KEYS[state.step])}</h1>
              {sub ? <span className="bc-sub">{sub}</span> : null}
            </div>
          </div>
          <div className="bc-body">{children}</div>
          <div className="bc-foot">
            {index > 0 ? (
              <button type="button" className="bc-btn" onClick={p.back} disabled={p.busy}>
                {t('onboarding.back')}
              </button>
            ) : null}
            {state.rerun ? (
              <button type="button" className="bc-btn is-link" onClick={p.cancel} disabled={p.busy}>
                {t('onboarding.exit')}
              </button>
            ) : null}
            <span className="bc-flex ob-err" role={p.error ? 'alert' : undefined}>
              {p.error}
            </span>
            <div className="bc-foot-right">
              {actions}
              {onNext ? (
                <button type="button" className="bc-btn is-primary" onClick={onNext} disabled={p.busy || nextDisabled}>
                  {nextLabel ?? t('onboarding.next')}
                </button>
              ) : null}
            </div>
          </div>
          {/* The import step shows the run itself. */}
          {state.step !== 'import' && (
            <div className="ob-import">
              <ImportProgress isLine />
            </div>
          )}
          <EngineFooter memory={state.draft.memory} step={state.step} notice={state.memoryNotice ?? null} />
        </div>
      </div>
    </div>
  )
}
