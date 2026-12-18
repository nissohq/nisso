import type { ReactNode } from 'react'
import { initials, useShownAvatar } from '../bots/BotAvatar'
import { botColor } from '../ui/botColor'

/** A titled block: a heading line (title, optional note, optional blue action) over a rounded card of rows. */
export function Group({ title, desc, action, children, label }: { title: string; desc?: string; action?: ReactNode; children: ReactNode; label?: string }) {
  return (
    <section className="st-group" aria-label={label ?? title}>
      <div className="st-group-head">
        <span className="st-group-text">
          <b>{title}</b>
          {desc && <span>{desc}</span>}
        </span>
        {action}
      </div>
      <div className="st-card">{children}</div>
    </section>
  )
}

/** A bot's round avatar in its colour with the initial (the uploaded image when it has one). */
export function Avatar({ profile, label, small }: { profile: string; label: string; small?: boolean }) {
  const url = useShownAvatar(profile)
  return (
    <span className={small ? 'st-avatar st-avatar-sm' : 'st-avatar'} style={{ background: url ? undefined : botColor(profile) }} aria-hidden="true">
      {url ? <img src={url} alt="" draggable={false} /> : initials(label).slice(0, 1)}
    </span>
  )
}

/** One card row: optional bot avatar, label with a description, meta text and a control on the right. */
export function Row({
  label,
  desc,
  meta,
  metaTone,
  bot,
  children,
  htmlFor
}: {
  label: ReactNode
  desc?: ReactNode
  meta?: ReactNode
  metaTone?: 'ok' | 'warn' | 'dim'
  /** Profile name: shows that bot's avatar in its colour. */
  bot?: string
  children?: ReactNode
  htmlFor?: string
}) {
  return (
    <div className="st-row">
      {bot !== undefined && <Avatar profile={bot} label={typeof label === 'string' ? label : bot} />}
      <span className="st-row-text">
        {htmlFor ? (
          <label className="st-row-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="st-row-label">{label}</span>
        )}
        {desc && <span className="st-row-desc">{desc}</span>}
      </span>
      {meta !== undefined && meta !== '' && <span className={metaTone ? `st-meta st-meta-${metaTone}` : 'st-meta'}>{meta}</span>}
      {children}
    </div>
  )
}

/** `isBusy`: pressed, and not answered yet. Not `disabled`, which would take the keyboard focus from it. */
export function Switch({ checked, onChange, label, disabled, isBusy }: { checked: boolean; onChange: () => void; label: string; disabled?: boolean; isBusy?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} aria-disabled={isBusy || undefined} className="st-switch" onClick={isBusy ? undefined : onChange}>
      <span className="st-switch-knob" />
    </button>
  )
}

/** `isBusy`: as with the switch. */
export function Btn({ children, onClick, danger, disabled, isBusy, label }: { children: ReactNode; onClick?: () => void; danger?: boolean; disabled?: boolean; isBusy?: boolean; label?: string }) {
  return (
    <button type="button" className={danger ? 'st-btn st-btn-danger' : 'st-btn'} onClick={isBusy ? undefined : onClick} disabled={disabled} aria-disabled={isBusy || undefined} aria-label={label}>
      {children}
    </button>
  )
}

export function Seg<T extends string | number>({ options, value, onChange, label }: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div className="st-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" className="st-seg-opt" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** A select drawn as the design's field; `children` are the <option>s. */
export function Select({ children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="st-select">
      <select {...rest}>{children}</select>
      <span className="st-select-caret" aria-hidden="true">
        ▾
      </span>
    </span>
  )
}

export const Note = ({ children, tone, role }: { children: ReactNode; tone?: 'bad'; role?: 'alert' | 'status' }) => (
  <p className={tone === 'bad' ? 'st-note st-note-bad' : 'st-note'} role={role}>
    {children}
  </p>
)

export { botColor }
