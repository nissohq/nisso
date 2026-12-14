import type { ReactNode } from 'react'

/** One settings-style section: a title and an intro over the content, in the 640 px column. */
export function SectionFrame({ title, intro, banner, children }: { title: string; intro?: ReactNode; banner?: ReactNode; children: ReactNode }) {
  return (
    <div className="st-main bp-main" role="region" aria-label={title}>
      <div className="st-col">
        <header className="st-head">
          <h2 className="st-title">{title}</h2>
          {intro && <span className="st-intro">{intro}</span>}
        </header>
        {banner}
        {children}
      </div>
    </div>
  )
}
