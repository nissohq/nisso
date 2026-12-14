import type { BotStatus } from '../../shared/home'
import { BotAvatar } from './BotAvatar'
import { useT } from '../i18n/I18nProvider'

interface Props {
  bots: BotStatus[]
  loaded: boolean
  failed: boolean
  selected: string | null
  onSelect: (name: string) => void
  /** Bots with a reply not opened yet. */
  unread?: ReadonlySet<string>
}

export function BotList({ bots, loaded, failed, selected, onSelect, unread }: Props) {
  const { t } = useT()
  return (
    <nav className="bot-list" aria-label={t('bots.list.navLabel')}>
      {failed && bots.length === 0 ? (
        <p className="muted-line sess-note">{t('common.unavailable')}</p>
      ) : (
        <ul className="sess-rows">
          {bots.map((b) => (
            <li key={b.name}>
              <button
                type="button"
                className="sess-row bot-list-row"
                aria-current={b.name === selected ? 'true' : undefined}
                onClick={() => onSelect(b.name)}
              >
                <BotAvatar profile={b.name} label={b.displayName} size={30} state={b.state} />
                <span className="bot-list-text">
                  <span className="bot-name">
                    {b.displayName}
                    {unread?.has(b.name) && <span className="unread-dot" role="img" aria-label={t('bots.list.newReply')} />}
                  </span>
                  <span className="sess-meta bot-list-task">{b.task || t('bots.list.idle')}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {loaded && !failed && bots.length === 0 && <p className="muted-line sess-note">{t('bots.list.empty')}</p>}
    </nav>
  )
}
