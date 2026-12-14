import { ChevronLeft } from 'lucide-react'
import type { ReactNode } from 'react'

/** The header of a full-screen view: back (named after where it leads), a title, and the view's own buttons. */
export function BackBar({ label, title, onBack, children }: { label: string; title?: ReactNode; onBack: () => void; children?: ReactNode }) {
  return (
    <header className="m-bar">
      <button type="button" className="m-back" aria-label={label} onClick={onBack}>
        <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
      </button>
      {title !== undefined && <h1 className="m-bar-title">{title}</h1>}
      {children}
    </header>
  )
}
