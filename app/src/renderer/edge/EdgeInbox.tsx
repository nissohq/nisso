import { groupInbox, type InboxItem } from '../../shared/inbox'
import { MachineTag } from '../machines/MachineTag'
import { previewOf, reasonOf, senderOf, subjectOf } from '../../shared/inboxText'
import { ItemAvatar } from '../home/InboxRow'
import { InlineAnswer } from '../home/InlineAnswer'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'

/** Answered only where they are shown whole: InlineAnswer has nothing for them. */
const IN_APP = new Set<InboxItem['kind']>(['engine', 'guest-join', 'homebase', 'project', 'takeover'])

function Card({ item, nameOf }: { item: InboxItem; nameOf: (n: string) => string }) {
  const { t } = useT()
  const open = () => void window.nisso.edgeOpenInApp({ kind: 'item', key: item.key })
  const sender = senderOf(item, nameOf)
  const preview = previewOf(item)
  return (
    <li className="edge-card">
      <ItemAvatar item={item} sender={sender} size={32} />
      <div className="edge-card-body">
        <button type="button" className="edge-card-text" title={t('edge.openInApp')} onClick={open}>
          <span className="edge-card-who">
            {sender} <span className="edge-card-why">{reasonOf(item)}</span> <MachineTag item={item} />
          </span>
          <span>{subjectOf(item)}</span>
          {preview && <span className="edge-card-more">{preview}</span>}
        </button>
        {item.machine || IN_APP.has(item.kind) ? (
          <div className="ia-actions">
            <button type="button" className="btn-outline" onClick={open}>
              {t('edge.openInApp')}
            </button>
          </div>
        ) : (
          <InlineAnswer item={item} compact onOpen={open} />
        )}
      </div>
    </li>
  )
}

/** Needs you, answered in place. */
export function EdgeInbox({ items }: { items: InboxItem[] }) {
  const { t } = useT()
  const nameOf = useBotNames()
  const { todo } = groupInbox(items, Math.floor(Date.now() / 1000))
  if (todo.length === 0)
    return (
      <div className="edge-none">
        <p className="edge-none-title">{t('home.list.zeroTitle')}</p>
        <p>{t('home.list.zeroHint')}</p>
      </div>
    )
  return (
    <ul className="edge-cards">
      {todo.map((i) => (
        <Card key={i.key} item={i} nameOf={nameOf} />
      ))}
    </ul>
  )
}
