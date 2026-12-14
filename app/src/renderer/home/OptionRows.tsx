import { useEffect, useRef } from 'react'
import { Check } from 'lucide-react'
import { useT } from '../i18n/I18nProvider'

export interface Option {
  label: string
  description?: string
  recommended?: boolean
}

/**
 * Option card rows: checkbox square, label (+ "Recommended" chip), muted digit at the right edge. Digits 1-9 pick the
 * matching row from anywhere while mounted (unless typing in a field or a modifier is held); `hotkeys` is off for
 * compact cards in the list.
 */
export function OptionRows({
  options,
  multi,
  value,
  onChange,
  disabled,
  hotkeys = true
}: {
  options: Option[]
  multi?: boolean
  value: string[]
  onChange(v: string[]): void
  disabled?: boolean
  hotkeys?: boolean
}) {
  const { t: tr } = useT()
  const toggle = (label: string) => {
    if (!multi) return onChange([label])
    onChange(value.includes(label) ? value.filter((v) => v !== label) : [...value, label])
  }
  const latest = useRef({ options, toggle, disabled })
  latest.current = { options, toggle, disabled }
  useEffect(() => {
    if (!hotkeys) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      const { options: opts, toggle: pick, disabled: off } = latest.current
      if (off || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (!/^[1-9]$/.test(e.key)) return
      const o = opts[Number(e.key) - 1]
      if (o) {
        e.preventDefault()
        pick(o.label)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [hotkeys])
  return (
    <div className="ia-options" role="group">
      {options.map((o, i) => (
        <button
          key={o.label}
          type="button"
          className="ia-option"
          aria-pressed={value.includes(o.label)}
          disabled={disabled}
          onClick={() => toggle(o.label)}
        >
          <span className="ia-option-box" aria-hidden="true">{value.includes(o.label) && <Check size={10} strokeWidth={3} />}</span>
          <span className="ia-option-main">
            <span className="ia-option-label">
              {o.label}
              {o.recommended && <span className="ia-pill">{tr('home.option.recommended')}</span>}
            </span>
            {o.description && <span className="ia-option-desc">{o.description}</span>}
          </span>
          {hotkeys && i < 9 && <span className="ia-option-key" aria-hidden="true">{i + 1}</span>}
        </button>
      ))}
    </div>
  )
}
