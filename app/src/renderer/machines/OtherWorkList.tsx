import { useState } from 'react'
import { otherKey, sessionKey, taskKey, type OtherMachine } from '../../shared/machines-inbox'
import { useT } from '../i18n/I18nProvider'
import { columnLabel } from '../kanban/Board'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { relativeTime } from '../ui/relativeTime'
import { useOthers } from './others'
import './machines.css'

const SHOWN = 3

/** The other machine's open tasks or newest conversations, above this one's own: a click opens it there. */
export function OtherWorkList({ of, bot = '' }: { of: 'tasks' | 'sessions'; bot?: string }) {
  const others = useOthers()
  return others.map((m) => <OfMachine key={m.id} m={m} of={of} bot={bot} />)
}

function OfMachine({ m, of, bot }: { m: OtherMachine; of: 'tasks' | 'sessions'; bot: string }) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const [isAll, setAll] = useState(false)
  const nameOf = (id: string): string => m.names[id] ?? id
  const rows =
    of === 'tasks'
      ? (m.work?.tasks ?? []).map((x) => ({ key: taskKey(x), title: x.title, meta: [columnLabel(x.status, t), x.assignee && nameOf(x.assignee)] }))
      : (m.work?.sessions ?? []).filter((x) => !bot || x.profile === bot).map((x) => ({ key: sessionKey(x), title: x.title || t('machines.work.untitled'), meta: [nameOf(x.profile), x.at > 0 && relativeTime(x.at)] }))
  if (!rows.length) return null
  const name = t(m.kind === 'vps' ? 'machines.work.vps' : 'machines.work.mac')
  return (
    <section className="mc-work" aria-label={name}>
      <header>
        <h2>{name} <span>· {rows.length}</span></h2>
        {rows.length > SHOWN && (
          <button type="button" aria-expanded={isAll} onClick={() => setAll((v) => !v)}>{isAll ? t('machines.work.fewer') : t('machines.work.all', { count: rows.length })}</button>
        )}
      </header>
      <div className="mc-work-rows">
        {(isAll ? rows : rows.slice(0, SHOWN)).map((r) => (
          <button key={r.key} type="button" onClick={() => host?.openItem(otherKey(m.id, r.key))}>
            <span className="mc-work-title">{r.title}</span>
            <span className="mc-work-meta">{r.meta.filter(Boolean).join(' · ')}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
