// Small building blocks of the "New bot" wizard, one per block kind of BotCreate.dc.html.
import type { ReactNode } from 'react'

export type BtnKind = 'gray' | 'primary' | 'link' | 'danger' | 'danger-fill'

export function Btn({ kind = 'gray', size, disabled, onClick, children, label }: { kind?: BtnKind; size?: 'sm' | 'xs'; disabled?: boolean; onClick?: () => void; children: ReactNode; label?: string }) {
  const cls = ['bc-btn', kind !== 'gray' ? `is-${kind}` : '', size ? `is-${size}` : ''].filter(Boolean).join(' ')
  return (
    <button type="button" className={cls} disabled={disabled} onClick={onClick} aria-label={label}>
      {children}
    </button>
  )
}

export function Head({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="bc-h">
      <b>{title}</b>
      {desc && <span>{desc}</span>}
    </div>
  )
}

export function Seg<T extends string>({ label, value, options, onPick }: { label?: string; value: T; options: readonly { key: T; label: string }[]; onPick(v: T): void }) {
  return (
    <div className="bc-seg-wrap">
      {label && <span className="bc-label">{label}</span>}
      <span className="bc-seg" role="group" aria-label={label}>
        {options.map((o) => (
          <button key={o.key} type="button" aria-pressed={o.key === value} onClick={() => onPick(o.key)}>
            {o.label}
          </button>
        ))}
      </span>
    </div>
  )
}

export function Field({ label, req, err, hint, children }: { label?: string; req?: boolean; err?: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="bc-field">
      {label && (
        <span className="bc-label">
          {label}
          {req && <span className="bc-req"> *</span>}
        </span>
      )}
      <span className="bc-field-row">{children}</span>
      {err && (
        <span role="alert" className="bc-err">
          {err}
        </span>
      )}
      {hint && <span className="bc-hint">{hint}</span>}
    </label>
  )
}

export function Switch({ on, label, onChange, disabled }: { on: boolean; label: string; onChange(v: boolean): void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="bc-switch" disabled={disabled} onClick={() => onChange(!on)}>
      <span className="bc-switch-knob" />
    </button>
  )
}

export function Chip({ tone, children }: { tone?: 'blue' | 'ok' | 'bad'; children: ReactNode }) {
  return <span className={`bc-chip${tone ? ` is-${tone}` : ''}`}>{children}</span>
}

export function Rows({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="bc-rows-wrap">
      {title && <b className="bc-rows-title">{title}</b>}
      <div className="bc-rows">{children}</div>
    </div>
  )
}

export interface RowProps {
  ico?: string
  av?: { color: string; ini: string; image?: string | null }
  radio?: boolean
  label: ReactNode
  mono?: boolean
  chips?: ReactNode
  desc?: ReactNode
  meta?: ReactNode
  dim?: boolean
  sel?: boolean
  onPick?: () => void
  end?: ReactNode
}

export function Row({ ico, av, radio, label, mono, chips, desc, meta, dim, sel, onPick, end }: RowProps) {
  const cls = ['bc-row', onPick ? 'is-pick' : '', sel ? 'is-sel' : '', dim ? 'is-dim' : ''].filter(Boolean).join(' ')
  const interactive = onPick
    ? {
        role: radio !== undefined ? 'radio' : 'button',
        'aria-checked': radio !== undefined ? radio : undefined,
        tabIndex: 0,
        onClick: onPick,
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onPick()
          }
        }
      }
    : {}
  return (
    <div className={cls} {...interactive}>
      {radio !== undefined && <span className={`bc-radio${radio ? ' is-on' : ''}`} aria-hidden />}
      {av && (
        <span className="bc-row-av" style={{ background: av.color }} aria-hidden>
          {av.image ? <img src={av.image} alt="" /> : av.ini}
        </span>
      )}
      {ico && (
        <span className="bc-row-ico" aria-hidden>
          {ico}
        </span>
      )}
      <span className="bc-row-main">
        <span className="bc-row-line">
          <span className={`bc-row-label${mono ? ' is-mono' : ''}`}>{label}</span>
          {chips}
        </span>
        {desc && <span className="bc-row-desc">{desc}</span>}
      </span>
      {meta && <span className="bc-row-meta">{meta}</span>}
      {end}
    </div>
  )
}

export function Note({ tone = 'info', children }: { tone?: 'info' | 'bad' | 'warn' | 'ok'; children: ReactNode }) {
  return <div className={`bc-note is-${tone}`}>{children}</div>
}
