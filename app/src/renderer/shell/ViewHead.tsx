import type { ReactNode } from 'react'

interface Props {
  /** Title text (truncates). Omit when `left` supplies custom content (e.g. a breadcrumb). */
  title?: ReactNode
  /** Inline muted meta next to the title. */
  meta?: ReactNode
  /** Custom left content, replacing title + meta. */
  left?: ReactNode
  /** Right-side action group. */
  children?: ReactNode
  /** Extra class on the inner row (e.g. a max-width). */
  rowClassName?: string
}

/** The one slim view header shared by chat and Files: same height, border and type scale. */
export function ViewHead({ title, meta, left, children, rowClassName }: Props) {
  return (
    <header className="view-head">
      <div className={rowClassName ? `view-head-row ${rowClassName}` : 'view-head-row'}>
        <div className="view-head-text">
          {left ?? (
            <>
              <h1 className="view-head-title">{title}</h1>
              {meta != null && <p className="view-head-meta">{meta}</p>}
            </>
          )}
        </div>
        {children != null && <div className="view-head-actions">{children}</div>}
      </div>
    </header>
  )
}
