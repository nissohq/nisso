import type { ReactNode } from 'react'

/** A card row that stacks: label (+ chips) over a field, then a note on the left and the buttons on the right. */
export function Stack({
  label,
  chips,
  desc,
  field,
  note,
  noteTone,
  acts
}: {
  label?: ReactNode
  chips?: ReactNode
  desc?: ReactNode
  field?: ReactNode
  note?: ReactNode
  noteTone?: 'warn' | 'ok' | 'bad'
  acts?: ReactNode
}) {
  return (
    <div className="st-row bp-stack">
      {(label || chips) && (
        <span className="bp-stack-top">
          {label && <span className="st-row-label">{label}</span>}
          {chips}
        </span>
      )}
      {desc && <span className="st-row-desc bp-stack-desc">{desc}</span>}
      {field}
      {(note || acts) && (
        <div className="bp-stack-acts">
          {note && (
            <span className={noteTone ? `bp-stack-note bp-note-${noteTone}` : 'bp-stack-note'} role={noteTone === 'bad' ? 'alert' : noteTone === 'ok' ? 'status' : undefined}>
              {note}
            </span>
          )}
          {!note && <span className="bp-stack-note" />}
          {acts}
        </div>
      )}
    </div>
  )
}

export const Chip = ({ children, tone }: { children: ReactNode; tone?: 'ok' | 'warn' | 'bad' | 'muted' }) => (
  <span className={`bp-chip bp-chip-${tone ?? 'muted'}`}>{children}</span>
)
