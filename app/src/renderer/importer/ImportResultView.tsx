import { useId, useMemo, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ImportResult } from '../../shared/importer'
import { cameTexts, leftOut, skippedGroups, todoTexts, warningGroups, type Group, type ResultAgent } from './resultGroups'
import { useBackend } from './useBackend'
import { useWords } from './useWords'
import './importer.css'

/** So many names stand on the line itself. */
const FEW = 3
const FIRST = 50
const MORE = 200
/** With more agents than this each one starts folded. */
const OPEN_AGENTS = 2

function GroupLine({ g }: { g: Group }) {
  const { t, num, many } = useWords()
  const [shown, setShown] = useState(0)
  const uid = useId()
  const isShort = g.items.length === g.n && g.n <= FEW
  const rest = g.items.length - shown
  return (
    <li className="imp-group">
      <span className="imp-group-text">{g.text}</span>
      {isShort ? (
        g.n > 0 && <span className="imp-group-names">{g.items.join(', ')}</span>
      ) : (
        <>
          {g.n > 0 && <span className="imp-n">{num(g.n)}</span>}
          {g.items.length > 0 && (
            <button type="button" className="imp-link" aria-expanded={shown > 0} aria-controls={uid} aria-label={t('importer.result.detailsOf', { text: g.text })} onClick={() => setShown(shown ? 0 : FIRST)}>
              {shown ? t('importer.result.hide') : t('importer.result.details')}
            </button>
          )}
        </>
      )}
      {shown > 0 && (
        <div id={uid} className="imp-group-all">
          <ul>
            {g.items.slice(0, shown).map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          {rest > 0 && (
            <button type="button" className="imp-link" onClick={() => setShown(shown + MORE)}>
              {t('importer.result.more', many(rest))}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

function Groups({ title, groups }: { title: string; groups: Group[] }) {
  const uid = useId()
  if (!groups.length) return null
  return (
    <div>
      <span className="imp-h" id={uid}>
        {title}
      </span>
      <ul className="imp-groups" aria-labelledby={uid}>
        {groups.map((g) => (
          <GroupLine key={g.key} g={g} />
        ))}
      </ul>
    </div>
  )
}

function AgentResult({ a, isFirstOpen, running }: { a: ResultAgent; isFirstOpen: boolean; running: boolean }) {
  const { t, num, many } = useWords()
  const [isOpen, setIsOpen] = useState(isFirstOpen)
  const uid = useId()
  const came = cameTexts(a, t, many)
  const skipped = useMemo(() => skippedGroups(a, t), [a, t])
  const warnings = useMemo(() => warningGroups(a, t), [a, t])
  const missing = leftOut(a)
  const cameText = came.join(', ') || t('importer.result.nothing')
  const isNotMade = a.bot === null && !running
  return (
    <section className="imp-agent" aria-labelledby={`${uid}name`}>
      <div className="imp-agent-head">
        <span className="imp-agent-text">
          <b id={`${uid}name`}>{a.name}</b>
          <span className="imp-hint">{isNotMade ? t('importer.result.noBot') : missing ? t('importer.result.summary', { came: cameText, n: num(missing) }) : cameText}</span>
        </span>
        {(skipped.length > 0 || warnings.length > 0) && (
          <button type="button" className={`imp-fold${isOpen ? ' is-open' : ''}`} aria-expanded={isOpen} aria-controls={`${uid}all`} aria-label={t('importer.panel.details', { name: a.name })} onClick={() => setIsOpen(!isOpen)}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {isOpen && (skipped.length > 0 || warnings.length > 0) && (
        <div className="imp-parts" id={`${uid}all`}>
          <Groups title={t('importer.result.missing')} groups={skipped} />
          <Groups title={t('importer.result.notes')} groups={warnings} />
        </div>
      )}
    </section>
  )
}

/** What came of an import: what is left for the user to do, then each agent. `running`: it can still grow. */
export function ImportResultView({ result, running = false }: { result: ImportResult | null; running?: boolean }) {
  const { t, many } = useWords()
  const uid = useId()
  const backend = useBackend()
  if (!result?.agents.length) return <p className="imp-hint">{t(running ? 'importer.progress.preparing' : 'importer.result.none')}</p>
  const todo = todoTexts(result, t, many)
  // The other memory is done with them by then.
  const isDigesting = backend === 'hindsight' && result.agents.some((a) => a.done.memories)
  return (
    <div className="imp">
      {running && <p className="imp-hint">{t('importer.result.running')}</p>}
      {todo.length > 0 && (
        <section className="imp-todo" aria-labelledby={uid}>
          <b id={uid}>{t('importer.result.todo')}</b>
          <ul>
            {todo.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </section>
      )}
      <div className="imp-agents">
        {result.agents.map((a) => (
          <AgentResult key={a.id} a={a} isFirstOpen={result.agents.length <= OPEN_AGENTS} running={running} />
        ))}
      </div>
      {isDigesting && <p className="imp-hint">{t('importer.todo.memories')}</p>}
    </div>
  )
}
