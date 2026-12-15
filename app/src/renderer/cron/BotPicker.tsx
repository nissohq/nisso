import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { botColor } from '../ui/botColor'
import './cronSchedule.css'

export interface PickerBot {
  id: string
  label: string
  /** How many it has in the list, where that is known. */
  count?: number
}

const initial = (s: string) => s.slice(0, 1).toUpperCase()

/** Compact bot filter: a pill (All bots / the picked bot) opening a small listbox popover. */
export function BotPicker({ bots, total, value, onChange }: { bots: PickerBot[]; total?: number; value: string; onChange(id: string): void }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const pill = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const options = [{ id: '', label: t('cron.bot.all'), count: total }, ...bots]
  const current = bots.find((b) => b.id === value)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        pill.current?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  useEffect(() => {
    if (open) list.current?.focus()
  }, [open])

  const toggle = () => {
    setActive(Math.max(0, options.findIndex((o) => o.id === value)))
    setOpen((o) => !o)
  }
  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
    pill.current?.focus()
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') setActive((a) => Math.min(options.length - 1, a + 1))
    else if (e.key === 'ArrowUp') setActive((a) => Math.max(0, a - 1))
    else if (e.key === 'Home') setActive(0)
    else if (e.key === 'End') setActive(options.length - 1)
    else if (e.key === 'Enter' || e.key === ' ') pick(options[active].id)
    else return
    e.preventDefault()
  }

  return (
    <div className="cs-pop-root" ref={root}>
      <button ref={pill} type="button" className="cs-pill" aria-haspopup="listbox" aria-expanded={open} onClick={toggle}>
        {current && <span className="cs-avatar" style={{ background: botColor(current.id) }} aria-hidden="true">{initial(current.label)}</span>}
        <span>{current ? current.label : t('cron.bot.all')}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div ref={list} className="cs-pop" role="listbox" aria-label={t('cron.bot.label')} tabIndex={-1} aria-activedescendant={`cs-bot-${active}`} onKeyDown={onKeyDown}>
          {options.map((o, i) => (
            <div
              key={o.id || 'all'}
              id={`cs-bot-${i}`}
              role="option"
              aria-selected={o.id === value}
              className={`cs-opt${i === active ? ' act' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o.id)}
            >
              {o.id ? <span className="cs-avatar" style={{ background: botColor(o.id) }} aria-hidden="true">{initial(o.label)}</span> : <span className="cs-avatar none" aria-hidden="true" />}
              <span className="cs-opt-name">{o.label}</span>
              {o.count !== undefined && <span className="cs-opt-n">{o.count}</span>}
              <span className="cs-opt-check">{o.id === value && <Check size={14} aria-hidden="true" />}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
