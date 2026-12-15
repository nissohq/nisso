import { useId, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ImportAgent, ImportKind } from '../../shared/importer'
import { agentTick, hasConversations, hasMemories, ownSkills, partTick, toggleAgent, toggleOne, type AgentPick } from './choice'
import { countHindsight } from './importStore'
import { Tickbox, tickOf } from './Tickbox'
import { useWords } from './useWords'
import { CAME_KEYS, channelText, problemText } from './words'

const HINDSIGHT_KEYS = { offline: 'importer.hindsight.offline', elsewhere: 'importer.hindsight.elsewhere', unreadable: 'importer.hindsight.unreadable' }
const SESSIONS_ERROR_KEYS = { newerVersion: 'importer.panel.sessionsNewer', unreadable: 'importer.panel.sessionsUnreadable' }
/** Some of the conversations can be read. */
const SESSIONS_PART_KEYS = { newerVersion: 'importer.panel.sessionsNewerSome', unreadable: 'importer.panel.sessionsUnreadableSome' }

interface PartProps {
  a: ImportAgent
  pick: AgentPick
  onPick: (p: AgentPick) => void
}

/** Skills or servers: all of them with one tick, or one by one. */
function ListPart({ a, title, items, picked, onPicked }: { a: ImportAgent; title: string; items: { id: string; name: string; note?: string }[]; picked: string[]; onPicked: (ids: string[]) => void }) {
  const { t } = useWords()
  const [isOpen, setIsOpen] = useState(false)
  const uid = useId()
  if (!items.length) return null
  const tick = partTick(picked.length, items.length)
  const label = t('importer.panel.chooseFrom', { part: title, name: a.name })
  return (
    <div className="imp-part">
      <div className="imp-line">
        <label className="imp-name">
          <Tickbox tick={tick} label={t('importer.panel.part', { name: a.name, part: title })} onToggle={() => onPicked(tick === 'on' ? [] : items.map((i) => i.id))} />
          {title}
        </label>
        <span className="imp-n">{picked.length === items.length ? items.length : t('importer.panel.picked', { n: picked.length, total: items.length })}</span>
        <button type="button" className="imp-link" aria-expanded={isOpen} aria-controls={uid} aria-label={label} onClick={() => setIsOpen(!isOpen)}>
          {isOpen ? t('importer.panel.chooseDone') : t('importer.panel.choose')}
        </button>
      </div>
      {isOpen && (
        <div className="imp-items" id={uid} role="group" aria-label={label}>
          {items.map((i) => (
            <div key={i.id}>
              <label className="imp-name">
                <Tickbox tick={tickOf(picked.includes(i.id))} label={i.name} onToggle={() => onPicked(toggleOne(picked, i.id))} describedBy={i.note ? `${uid}${i.id}` : undefined} />
                {i.name}
              </label>
              {i.note && (
                <span className="imp-hint" id={`${uid}${i.id}`}>
                  {i.note}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const memoryCount = (a: ImportAgent): number => a.memories.files + a.memories.nisso + (a.hindsight?.count ?? 0)

function Memories({ a, pick, onPick, isCounting }: PartProps & { isCounting: boolean }) {
  const { t, num } = useWords()
  if (!hasMemories(a)) return null
  return (
    <div className="imp-part">
      <div className="imp-line">
        <label className="imp-name">
          <Tickbox tick={tickOf(pick.memories)} label={t('importer.panel.part', { name: a.name, part: t('importer.panel.memories') })} onToggle={() => onPick({ ...pick, memories: !pick.memories })} />
          {t('importer.panel.memories')}
        </label>
        <span className="imp-n">{num(memoryCount(a))}</span>
        {!a.hindsight && isCounting && <span className="imp-hint">{t('importer.panel.counting')}</span>}
      </div>
    </div>
  )
}

function Conversations({ a, pick, onPick }: PartProps) {
  const { t, num } = useWords()
  const uid = useId()
  if (!hasConversations(a)) return null
  const { people, people90d, automatic } = a.sessions
  const ranges = [
    { range: 'all' as const, label: t('importer.panel.all'), n: people },
    { range: '90d' as const, label: t('importer.panel.last90'), n: people90d }
  ]
  return (
    <div className="imp-part">
      <div className="imp-line">
        <label className="imp-name">
          <Tickbox tick={tickOf(pick.conversations)} label={t('importer.panel.part', { name: a.name, part: t('importer.panel.conversations') })} onToggle={() => onPick({ ...pick, conversations: !pick.conversations })} />
          {t('importer.panel.conversations')}
        </label>
        <div className="imp-radios" role="radiogroup" aria-label={t('importer.panel.howMany', { name: a.name })}>
          {ranges.map((r) => (
            <label key={r.range} className="imp-radio">
              <input type="radio" name={uid} checked={pick.range === r.range} disabled={!pick.conversations} onChange={() => onPick({ ...pick, range: r.range })} />
              {r.label} <span className="imp-n">{num(r.n)}</span>
            </label>
          ))}
        </div>
      </div>
      {automatic > 0 && (
        <div className="imp-items">
          <div>
            <label className="imp-name">
              <Tickbox tick={tickOf(pick.automatic)} disabled={!pick.conversations} describedBy={`${uid}auto`} onToggle={() => onPick({ ...pick, automatic: !pick.automatic })} />
              {t('importer.panel.automatic')} {/* How many of the last 90 days there are is not known. */}
              {pick.range === 'all' && <span className="imp-n">{num(automatic)}</span>}
            </label>
            <span className="imp-hint" id={`${uid}auto`}>
              {t('importer.panel.automaticHint')}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

/** One thing to tick, with what to know about it behind it. */
function OnePart({ a, title, note, n, isOn, isDisabled, onToggle }: { a: ImportAgent; title: string; note: string; n?: number; isOn: boolean; isDisabled?: boolean; onToggle: () => void }) {
  const { t, num } = useWords()
  const uid = useId()
  return (
    <div className="imp-part">
      <div className="imp-line">
        <label className="imp-name">
          <Tickbox tick={tickOf(isOn)} disabled={isDisabled} label={t('importer.panel.part', { name: a.name, part: title })} describedBy={uid} onToggle={onToggle} />
          {title}
        </label>
        {n !== undefined && <span className="imp-n">{num(n)}</span>}
        <span className="imp-hint" id={uid}>
          {note}
        </span>
      </div>
    </div>
  )
}

/** How much would come of what is ticked, for the closed row. */
function Amounts({ a, pick, kind, isCounting }: Pick<PartProps, 'a' | 'pick'> & { kind: ImportKind; isCounting: boolean }) {
  const { t, many } = useWords()
  const { people, people90d, automatic } = a.sessions
  const n = {
    skills: pick.skills.length,
    mcp: pick.mcp.length,
    memories: pick.memories && hasMemories(a) ? memoryCount(a) : 0,
    conversations: !pick.conversations ? 0 : pick.range === '90d' ? people90d : people + (pick.automatic ? automatic : 0),
    schedules: pick.schedules && kind === 'hermes' ? a.schedules : 0,
    tasks: pick.tasks ? a.tasks : 0
  }
  const parts = [
    n.skills && t(CAME_KEYS.skills, many(n.skills)),
    n.mcp && t(CAME_KEYS.mcp, many(n.mcp)),
    n.memories && t('importer.panel.memoryCount', many(n.memories)),
    n.conversations && t(CAME_KEYS.conversations, many(n.conversations)),
    n.schedules && t(CAME_KEYS.schedules, many(n.schedules)),
    n.tasks && t(CAME_KEYS.tasks, many(n.tasks)),
    isCounting && !a.hindsight && pick.memories && t('importer.panel.counting')
  ].filter(Boolean)
  return parts.length ? <span className="imp-n">{parts.join(' · ')}</span> : null
}

/** One agent of the old assistant: what of it comes along. The main one is open at first, so that the user sees what that is. */
export function AgentRow({ a, pick, onPick, kind, keys, isCounting }: PartProps & { kind: ImportKind; keys: boolean; isCounting: boolean }) {
  const { t, many } = useWords()
  const [isOpen, setIsOpen] = useState(a.main)
  const uid = useId()
  const tick = agentTick(a, pick, kind)
  const h = a.hindsight?.state
  // What cannot come is said on the closed row too: nobody opens it to look for that.
  const notes = [
    ...(a.problems.length ? [t('importer.panel.unreadable', { names: [...new Set(a.problems.map((p) => problemText(p, t)))].join(', ') })] : []),
    ...(a.sessionsError ? [t((hasConversations(a) ? SESSIONS_PART_KEYS : SESSIONS_ERROR_KEYS)[a.sessionsError])] : []),
    ...(h === 'elsewhere' || h === 'unreadable' ? [t(HINDSIGHT_KEYS[h])] : [])
  ]
  const mcpNote = (m: ImportAgent['mcp'][number]) => [m.needsKeys && !keys && t('importer.panel.needsKey'), m.usesSourcePath && t('importer.panel.needsFolder')].filter(Boolean).join('; ') || undefined
  return (
    <li className={`imp-agent${pick.isOn ? '' : ' is-off'}`}>
      <div className="imp-agent-head">
        <Tickbox id={`${uid}tick`} tick={tick} onToggle={() => onPick(toggleAgent(a, pick, kind))} describedBy={`${uid}desc`} />
        <span className="imp-agent-text">
          <label htmlFor={`${uid}tick`}>{a.name}</label>
          <span className="imp-hint" id={`${uid}desc`}>
            {t(a.isGone ? 'importer.panel.gone' : a.main ? 'importer.panel.main' : a.hasBot ? 'importer.panel.known' : 'importer.panel.newBot')}
          </span>
          {!isOpen && <Amounts a={a} pick={pick} kind={kind} isCounting={isCounting} />}
        </span>
        <button type="button" className={`imp-fold${isOpen ? ' is-open' : ''}`} aria-expanded={isOpen} aria-controls={`${uid}parts`} aria-label={t('importer.panel.details', { name: a.name })} onClick={() => setIsOpen(!isOpen)}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      {notes.map((n) => (
        <p key={n} className="imp-note">
          {n}
        </p>
      ))}
      {h === 'offline' && (
        <p className="imp-note">
          {t('importer.hindsight.offline')}{' '}
          <button type="button" className="imp-link" disabled={isCounting} onClick={() => void countHindsight()}>
            {t('importer.panel.again')}
          </button>
        </p>
      )}
      {isOpen && (
        <fieldset className="imp-parts" id={`${uid}parts`} aria-label={a.name} disabled={!pick.isOn}>
          {a.main && a.hasSoul && (
            <div className="imp-part">
              <label className="imp-name">
                <Tickbox tick={tickOf(pick.persona)} describedBy={`${uid}persona`} onToggle={() => onPick({ ...pick, persona: !pick.persona })} />
                {t('importer.panel.persona')}
              </label>
              <span className="imp-hint imp-under" id={`${uid}persona`}>
                {t('importer.panel.personaHint')}
              </span>
            </div>
          )}
          <ListPart a={a} title={t('importer.panel.skills')} items={ownSkills(a)} picked={pick.skills} onPicked={(skills) => onPick({ ...pick, skills })} />
          <ListPart a={a} title={t('importer.panel.mcp')} items={a.mcp.map((m) => ({ id: m.name, name: m.name, note: mcpNote(m) }))} picked={pick.mcp} onPicked={(mcp) => onPick({ ...pick, mcp })} />
          <Memories a={a} pick={pick} onPick={onPick} isCounting={isCounting} />
          <Conversations a={a} pick={pick} onPick={onPick} />
          {a.schedules > 0 && kind === 'hermes' && (
            <OnePart a={a} title={t('importer.panel.schedules')} note={t('importer.panel.schedulesPaused')} n={a.schedules} isOn={pick.schedules} onToggle={() => onPick({ ...pick, schedules: !pick.schedules })} />
          )}
          {a.tasks > 0 && <OnePart a={a} title={t('importer.panel.tasks')} note={t('importer.panel.tasksPaused')} n={a.tasks} isOn={pick.tasks} onToggle={() => onPick({ ...pick, tasks: !pick.tasks })} />}
          {a.telegram && (
            <OnePart a={a} title={t('importer.panel.telegram')} note={t(keys ? 'importer.panel.telegramOff' : 'importer.panel.telegramNeedsKeys')} isOn={pick.telegram} isDisabled={!keys} onToggle={() => onPick({ ...pick, telegram: !pick.telegram })} />
          )}
          {a.schedules > 0 && kind === 'openclaw' && <p className="imp-hint">{t('importer.panel.schedulesListed', many(a.schedules))}</p>}
          {a.channels.length > 0 && <p className="imp-hint">{t('importer.panel.channels', { names: a.channels.map(channelText).join(', ') })}</p>}
        </fieldset>
      )}
    </li>
  )
}
