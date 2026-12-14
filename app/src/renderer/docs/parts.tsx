// Small shared pieces of the Documents page: author dot, star, popup menu.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { authorHue } from './format'

/** 16 px (or `size`) initial in the author's colour; the user is neutral. */
export function AuthorDot({ author, label, size = 16, ring }: { author: string; label: string; size?: number; ring?: boolean }) {
  const hue = authorHue(author)
  return (
    <span
      className={hue === null ? 'dc-dot is-user' : 'dc-dot'}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.45)), ['--dot-hue' as string]: hue ?? 0 }}
      data-ring={ring ? 'true' : undefined}
      aria-hidden="true"
    >
      {(label.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
}

export function Star({ on, className }: { on: boolean; className?: string }) {
  return (
    <span className={`dc-star${on ? ' is-on' : ''}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {on ? '★' : '☆'}
    </span>
  )
}

export interface MenuEntry {
  label: string
  ico?: string
  keys?: string
  danger?: boolean
  sep?: boolean
  disabled?: boolean
  onSelect: () => void
}

/**
 * A popup menu at a point or under an anchor (Escape / outside click / blur close it, arrows move, Enter picks).
 * Positioned in the viewport and kept inside it.
 */
export function PopMenu({ x, y, items, onClose, width = 230, label }: { x: number; y: number; items: MenuEntry[]; onClose: () => void; width?: number; label?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const enabled = items.map((it, i) => (it.disabled ? -1 : i)).filter((i) => i >= 0)
  const [active, setActive] = useState(-1)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({ left: Math.max(4, Math.min(x, window.innerWidth - r.width - 6)), top: Math.max(4, Math.min(y, window.innerHeight - r.height - 6)) })
  }, [x, y])
  useEffect(() => {
    ref.current?.focus()
    const down = (ev: MouseEvent) => {
      if (!ref.current?.contains(ev.target as Node)) onClose()
    }
    document.addEventListener('mousedown', down)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('mousedown', down)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  const pick = (i: number) => {
    const it = items[i]
    if (!it || it.disabled) return
    onClose()
    it.onSelect()
  }
  return (
    <div
      ref={ref}
      className="dc-menu"
      role="menu"
      aria-label={label}
      tabIndex={-1}
      style={{ ...pos, width }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(ev) => {
        const at = enabled.indexOf(active)
        if (ev.key === 'Escape' || ev.key === 'Tab') {
          ev.preventDefault()
          onClose()
        } else if (ev.key === 'ArrowDown') {
          ev.preventDefault()
          setActive(enabled[(at + 1) % enabled.length])
        } else if (ev.key === 'ArrowUp') {
          ev.preventDefault()
          setActive(enabled[(at - 1 + enabled.length) % enabled.length])
        } else if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          if (active >= 0) pick(active)
        }
      }}
    >
      {items.map((it, i) => (
        <MenuRow key={it.label} it={it} active={i === active} onEnter={() => setActive(i)} onPick={() => pick(i)} />
      ))}
    </div>
  )
}

function MenuRow({ it, active, onEnter, onPick }: { it: MenuEntry; active: boolean; onEnter: () => void; onPick: () => void }): ReactNode {
  return (
    <>
      {it.sep && <div className="dc-menu-sep" role="separator" />}
      <div
        role="menuitem"
        aria-disabled={it.disabled || undefined}
        className={`dc-menu-item${it.danger ? ' is-danger' : ''}`}
        data-active={active ? 'true' : undefined}
        onMouseEnter={onEnter}
        onClick={onPick}
      >
        <span className="dc-menu-ico" aria-hidden="true">
          {it.ico}
        </span>
        <span className="dc-menu-label">{it.label}</span>
        {it.keys && <span className="dc-menu-keys">{it.keys}</span>}
      </div>
    </>
  )
}
