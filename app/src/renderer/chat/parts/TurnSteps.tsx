import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { groupSteps, kindOf } from '../toolKinds'
import { argsContext, formatDuration, pretty } from './ToolCard'
import { useT } from '../../i18n/I18nProvider'

export interface TurnStep {
  id: string
  name: string
  summary?: string
  durationS?: number
  args?: unknown
  result?: unknown
  isError?: boolean
}

export const OUTPUT_LIMIT = 2000

function Output({ text }: { text: string }) {
  const { t } = useT()
  const [full, setFull] = useState(false)
  const cut = !full && text.length > OUTPUT_LIMIT
  return (
    <>
      <pre className="turn-step-pre">{cut ? text.slice(0, OUTPUT_LIMIT) : text}</pre>
      {cut && (
        <button type="button" className="turn-link" onClick={() => setFull(true)}>
          {t('chat.fullOutput')}
        </button>
      )}
    </>
  )
}

function firstLine(v: unknown): string | null {
  if (v === undefined || v === null) return null
  const t = typeof v === 'string' ? v : pretty(v)
  return t.split('\n').find((l) => l.trim())?.trim() ?? null
}

export function StepRow({ step, nested }: { step: TurnStep; nested?: boolean }) {
  const [open, setOpen] = useState(false)
  const kind = kindOf(step.name)
  const Icon = kind.icon
  const line = step.isError ? firstLine(step.result) || step.summary || argsContext(step.args) : step.summary || argsContext(step.args)
  const hasArgs = !!step.args && typeof step.args === 'object' && Object.keys(step.args).length > 0
  return (
    <li className={`turn-row${step.isError ? ' is-error' : ''}${nested ? ' is-nested' : ''}`}>
      <button type="button" className="turn-row-head" aria-expanded={open} aria-label={`${kind.label}${line ? ` ${line}` : ''}`} onClick={() => setOpen((o) => !o)}>
        <span className="turn-ico" aria-hidden>
          <Icon size={12} />
        </span>
        <span className="turn-row-text">
          <span className="turn-row-label">{kind.label}</span>
          {line && <span className="turn-row-line">{line}</span>}
        </span>
        {typeof step.durationS === 'number' && <span className="turn-row-dur">{formatDuration(step.durationS)}</span>}
      </button>
      {open && (
        <div className="turn-row-body">
          {hasArgs && <Output text={pretty(step.args)} />}
          {step.result !== undefined && <Output text={pretty(step.result)} />}
        </div>
      )}
    </li>
  )
}

function GroupRow({ kind, steps }: { kind: ReturnType<typeof kindOf>; steps: TurnStep[] }) {
  const [open, setOpen] = useState(false)
  const Icon = kind.icon
  const failed = steps.some((s) => s.isError)
  const total = steps.reduce((a, s) => a + (s.durationS ?? 0), 0)
  const known = steps.some((s) => typeof s.durationS === 'number')
  return (
    <li className={`turn-row${failed ? ' is-error' : ''}`}>
      <button type="button" className="turn-row-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="turn-ico" aria-hidden>
          <Icon size={12} />
        </span>
        <span className="turn-row-text">
          <span className="turn-row-label">
            {kind.label} ×{steps.length}
          </span>
        </span>
        {known && <span className="turn-row-dur">{formatDuration(total)}</span>}
        {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
      </button>
      {open && (
        <ul className="turn-rows is-nested">
          {steps.map((s) => (
            <StepRow key={s.id} step={s} nested />
          ))}
        </ul>
      )}
    </li>
  )
}

export function TurnSteps({ steps }: { steps: TurnStep[] }) {
  return (
    <ul className="turn-rows">
      {groupSteps(steps).map((g) =>
        g.steps.length === 1 ? <StepRow key={g.steps[0].id} step={g.steps[0]} /> : <GroupRow key={g.steps[0].id} kind={g.kind} steps={g.steps} />
      )}
    </ul>
  )
}
