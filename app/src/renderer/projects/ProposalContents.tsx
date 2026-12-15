import { AppWindow, Calendar, FileText, Folder, MessageSquare, SquareCheck } from 'lucide-react'
import { useState } from 'react'
import { visibleText, type DocNow, type LeftItem, type ProjectProposal } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import { leftText, type CountKind } from './LeftDialog'
import { useProjects } from './useProjects'
import './projects.css'

interface Item {
  kind: CountKind
  key: string
  now?: DocNow
}

const ICONS = { session: MessageSquare, doc: FileText, folder: Folder, task: SquareCheck, job: Calendar, app: AppWindow }
const ORDER: readonly CountKind[] = ['folder', 'session', 'doc', 'task', 'job', 'app']
/** A longer list is folded, but never its folders: an approval says that the owner saw what is in them. */
const FEW = 5

// White space, but not U+FEFF, which cannot be seen and is shown by its code.
const SPACES = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g
/** A title is one line: its line breaks are no characters to show. A path is shown as it is. */
const oneLine = (title: string): string => title.replace(SPACES, ' ').replace(/^ | $/g, '')

const byKind = (items: Item[]): Item[] => ORDER.flatMap((k) => items.filter((i) => i.kind === k))

const contentsOf = (p: ProjectProposal): Item[] =>
  byKind([...p.items, ...p.docs.map((key): Item => {
    const now = p.docsNow?.[key]
    return { kind: now?.kind === 'folder' ? 'folder' : 'doc', key, now }
  })])

/** What could not be moved: a document by its path, anything else as `<kind>:<key>`. */
const leftOf = (p: ProjectProposal): Item[] => {
  const refs = new Map<string, Item>(p.items.map((r) => [`${r.kind}:${r.key}`, r]))
  return byKind((p.left ?? []).map((x) => refs.get(x) ?? { kind: 'doc', key: x }))
}

/** All that an approval of the proposal would move. */
export function ProposalContents({ proposal }: { proposal: ProjectProposal }) {
  const { t } = useT()
  const items = contentsOf(proposal)
  if (!items.length) return <p className="pj-prop-what">{t('projects.proposal.empty')}</p>
  return <Items head={t('projects.proposal.contents', { what: leftText(items, t, ORDER) })} items={items} proposal={proposal} />
}

/** What an approved one could not move; nothing when there is none. */
export function ProposalLeft({ proposal }: { proposal: ProjectProposal }) {
  const { t } = useT()
  const items = leftOf(proposal)
  return items.length > 0 && <Items head={t('projects.proposal.left', { what: leftText(items, t, ORDER) })} items={items} proposal={proposal} />
}

function Items({ head, items, proposal }: { head: string; items: Item[]; proposal: ProjectProposal }) {
  const { t } = useT()
  const { left } = useProjects()
  const [isOpen, setOpen] = useState(false)
  const folders = items.filter((i) => i.kind === 'folder')
  const rest = items.filter((i) => i.kind !== 'folder')
  const room = items.length > FEW ? Math.max(0, FEW - 1 - folders.length) : FEW
  const isLong = rest.length > room
  const titleOf = ({ kind, key }: Item): string => {
    if (kind === 'doc' || kind === 'folder') return key
    const title = oneLine(left.find((l) => l.kind === kind && l.key === key)?.title || proposal.titles?.[key] || '')
    return title || (kind === 'session' ? t('projects.proposal.untitled') : key)
  }
  const noteOf = ({ now }: Item): string => {
    if (now?.kind === 'gone') return t('projects.proposal.gone')
    if (now?.kind !== 'folder') return ''
    if (now.unread) return t('projects.proposal.unread')
    const files = t(now.more ? 'projects.proposal.filesMore' : 'projects.proposal.files', { count: now.files ?? 0 })
    return now.hidden ? t('projects.proposal.andHidden', { files }) : files
  }
  return (
    <div className="pj-prop-items">
      <p className="pj-prop-what">{head}</p>
      <ul>
        {[...folders, ...(isOpen ? rest : rest.slice(0, room))].map((i) => {
          const Icon = ICONS[i.kind]
          const note = noteOf(i)
          return (
            <li key={`${i.kind}:${i.key}`}>
              <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>{visibleText(titleOf(i))}</span>
              {note && <span className="pj-prop-note">{note}</span>}
            </li>
          )
        })}
      </ul>
      {isLong && (
        <button type="button" className="pj-prop-more" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
          {isOpen ? t('projects.proposal.less') : t('projects.proposal.all', { n: items.length })}
        </button>
      )}
    </div>
  )
}
