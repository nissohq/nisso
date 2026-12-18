import { ChevronLeft } from 'lucide-react'
import type { ReactNode } from 'react'

/**
 * The header of a full-screen view: back (named after where it leads), a title, and the view's own buttons. `isNamed`:
 * the name is shown beside the arrow, for a view with its title under the bar.
 * Without `onBack` there is no way back: a tab of the app around this page.
 */
export function BackBar({ label, title, isNamed, onBack, children }: { label: string; title?: ReactNode; isNamed?: boolean; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="m-bar">
      {onBack && (
        <button type="button" className={isNamed ? 'm-back is-named' : 'm-back'} aria-label={label} onClick={onBack}>
          <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
          {isNamed && <span>{label}</span>}
        </button>
      )}
      {title !== undefined && <h1 className="m-bar-title">{title}</h1>}
      {children}
    </header>
  )
}
