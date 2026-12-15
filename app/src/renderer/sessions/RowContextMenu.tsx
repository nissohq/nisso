import { Check, SquarePlus, type LucideIcon } from 'lucide-react'
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'

export interface RowMenuItem {
  /** Needed where two labels can be the same; the label otherwise. */
  id?: string
  label: string
  icon?: LucideIcon
  /** In place of the icon. */
  mark?: ReactNode
  onSelect: () => void
  /** Destructive: red, and asks again in place (the label turns into this text) before running. */
  confirm?: string
  /** Muted caption shown above this item: it starts a group of that name, up to the next separator. */
  section?: string
  /** Separator line above this item. */
  separator?: boolean
  /** Shown as current (e.g. the project the conversation is in). */
  checked?: boolean
}

interface Props {
  x: number
  y: number
  items: RowMenuItem[]
  onClose: () => void
}

/** The items in their groups; `section` is the name of one. */
function groupsOf(items: RowMenuItem[]): { section?: string; items: RowMenuItem[] }[] {
  const out: { section?: string; items: RowMenuItem[] }[] = []
  for (const item of items) {
    if (!out.length || item.section || item.separator) out.push({ section: item.section, items: [] })
    out[out.length - 1].items.push(item)
  }
  return out
}

/**
 * Small popover at the cursor; closes on outside click, Escape and selection. Stays inside the window. The arrow keys go
 * through it, and what had the focus before gets it back.
 */
export function RowContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const opener = useRef<HTMLElement | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const [armed, setArmed] = useState<string | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4))
    const top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4))
    setPos({ left, top })
  }, [x, y, items.length])
  useLayoutEffect(() => {
    const before = document.activeElement
    if (before instanceof HTMLElement && !ref.current?.contains(before)) opener.current = before
    ref.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [])
  const giveBack = () => opener.current?.focus({ preventScroll: true })
  const move = (e: ReactKeyboardEvent) => {
    const all = [...(ref.current?.querySelectorAll('button') ?? [])]
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    all.at(to % all.length)?.focus()
  }
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      giveBack()
      onClose()
    }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  const row = ({ id, label, icon: Icon, mark, onSelect, confirm, checked }: RowMenuItem) => {
    const key = id ?? label
    const isArmed = armed === key
    return (
      <button
        key={key}
        type="button"
        role={checked === undefined ? 'menuitem' : 'menuitemradio'}
        aria-checked={checked}
        className={`row-menu-item${confirm ? ' row-menu-danger' : ''}${checked ? ' row-menu-checked' : ''}`}
        onClick={() => {
          if (confirm && !isArmed) {
            setArmed(key)
            return
          }
          // First, so that what the item opens can take it.
          giveBack()
          onSelect()
          onClose()
        }}
      >
        {mark ?? (Icon && <Icon size={14} strokeWidth={1.6} aria-hidden />)}
        <span className="row-menu-label">{isArmed ? confirm : label}</span>
        {checked && <Check size={14} strokeWidth={1.8} aria-hidden />}
      </button>
    )
  }
  return (
    <div ref={ref} className="row-menu" role="menu" style={pos} onKeyDown={move}>
      {groupsOf(items).map(({ section, items: group }, i) => (
        <Fragment key={group[0].id ?? group[0].label}>
          {(section || group[0].separator) && <div className="row-menu-sep" role="separator" />}
          {section ? (
            <div className="row-menu-group" role="group" aria-labelledby={`${menuId}-${i}`}>
              <div className="row-menu-section" id={`${menuId}-${i}`}>{section}</div>
              {group.map(row)}
            </div>
          ) : (
            group.map(row)
          )}
        </Fragment>
      ))}
    </div>
  )
}

export const NEW_TAB_ICON = SquarePlus
