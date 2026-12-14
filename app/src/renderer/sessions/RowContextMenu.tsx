import { SquarePlus, type LucideIcon } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface RowMenuItem {
  label: string
  icon: LucideIcon
  onSelect: () => void
  /** Destructive: red, and asks again in place (the label turns into this text) before running. */
  confirm?: string
  /** Muted caption shown above this item (starts a new group with a separator). */
  section?: string
  /** Separator line above this item. */
  separator?: boolean
  /** Shown as current (e.g. the folder the conversation is in). */
  checked?: boolean
}

interface Props {
  x: number
  y: number
  items: RowMenuItem[]
  onClose: () => void
}

/** Small popover at the cursor; closes on outside click, Escape and selection. Stays inside the window. */
export function RowContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)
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
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  return (
    <div ref={ref} className="row-menu" role="menu" style={pos}>
      {items.map(({ label, icon: Icon, onSelect, confirm, section, separator, checked }) => {
        const isArmed = armed === label
        return (
          <Fragment key={label}>
            {(separator || section) && <div className="row-menu-sep" role="separator" />}
            {section && <div className="row-menu-section">{section}</div>}
            <button
              type="button"
              role={checked === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={checked}
              className={`row-menu-item${confirm ? ' row-menu-danger' : ''}${checked ? ' row-menu-checked' : ''}`}
              onClick={() => {
                if (confirm && !isArmed) {
                  setArmed(label)
                  return
                }
                onSelect()
                onClose()
              }}
            >
              <Icon size={14} strokeWidth={1.6} aria-hidden />
              {isArmed ? confirm : label}
            </button>
          </Fragment>
        )
      })}
    </div>
  )
}

export const NEW_TAB_ICON = SquarePlus
