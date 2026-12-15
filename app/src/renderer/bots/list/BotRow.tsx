import { BotAvatar } from '../BotAvatar'
import { metaLine, statusLine, type BotRowData } from './botRows'
import { usePrimaryBot } from '../../hooks/usePrimaryBot'
import { useT } from '../../i18n/I18nProvider'

interface Props {
  row: BotRowData
  selected: boolean
  /** The "Manage sidebar" checklist: a checkbox instead of the hover buttons and the chevron. */
  manage: boolean
  /** No connection: grey dots, "Last: …". */
  offline: boolean
  /** Show the "Hidden" tag (hidden bots listed in their own group). */
  hiddenTag: boolean
  onPick(): void
  onChat(): void
  onToggleHidden(): void
}

/** The coloured state dot on a bot avatar (shared by the list rows and the overview panel). */
export function BotDot({ tone, offline }: { tone: string; offline?: boolean }) {
  return <span className={`bl-dot is-${offline ? 'offline' : tone}`} aria-hidden="true" />
}

export function BotRow({ row, selected, manage, offline, hiddenTag, onPick, onChat, onToggleHidden }: Props) {
  const { t } = useT()
  const primary = usePrimaryBot() === row.name
  const sl = statusLine(row)
  const shown = !row.hidden
  const cls = ['bl-row', selected && !manage ? 'is-selected' : '', offline ? 'is-offline' : ''].filter(Boolean).join(' ')
  return (
    <div
      className={cls}
      role="button"
      tabIndex={0}
      aria-label={row.displayName}
      aria-current={selected && !manage ? 'true' : undefined}
      onClick={manage ? onToggleHidden : onPick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (manage) onToggleHidden()
          else onPick()
        }
      }}
    >
      {manage && (
        <button
          type="button"
          role="checkbox"
          aria-checked={shown}
          aria-label={t('bots.row.inSidebar', { name: row.displayName })}
          className="bl-check"
          onClick={(e) => {
            e.stopPropagation()
            onToggleHidden()
          }}
        >
          {shown ? '✓' : ''}
        </button>
      )}
      <span className="bl-ava">
        <BotAvatar profile={row.name} label={row.displayName} size={34} />
        <BotDot tone={sl.tone} offline={offline} />
      </span>
      <span className="bl-text">
        <span className="bl-line1">
          <span className="bl-name">{row.displayName}</span>
          {row.meta.role && <span className="bl-role">{row.meta.role}</span>}
          {primary && <span className="bl-tag">{t('bots.row.primaryTag')}</span>}
          {hiddenTag && !manage && <span className="bl-tag">{t('bots.row.hiddenTag')}</span>}
        </span>
        <span className={`bl-status is-${offline ? 'offline' : sl.tone}`}>{offline ? t('bots.row.lastKnown', { status: sl.text }) : sl.text}</span>
        <span className="bl-meta">{metaLine(row.meta)}</span>
      </span>
      {row.waiting > 0 && <span className="bl-wait">{t('bots.row.waiting', { count: row.waiting })}</span>}
      {!manage && (
        <span className="bl-tail">
          <button
            type="button"
            className="bl-hover"
            onClick={(e) => {
              e.stopPropagation()
              onChat()
            }}
          >
            {t('bots.row.chat')}
          </button>
          <button
            type="button"
            className="bl-hover is-icon"
            title={shown ? t('bots.actions.hideFromSidebar') : t('bots.actions.showInSidebar')}
            aria-label={shown ? t('bots.actions.hideFromSidebar') : t('bots.actions.showInSidebar')}
            onClick={(e) => {
              e.stopPropagation()
              onToggleHidden()
            }}
          >
            {shown ? '⊘' : '◉'}
          </button>
          <span className="bl-chev" aria-hidden="true">
            ›
          </span>
        </span>
      )}
    </div>
  )
}
