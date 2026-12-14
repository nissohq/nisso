import { BotAvatar } from '../BotAvatar'
import { BotActionsMenu } from '../actions/BotActionsMenu'
import { useNav } from '../../shell/Nav'
import type { BotMeta } from './useBotMeta'
import { useT } from '../../i18n/I18nProvider'

/** The bot page header: back link, avatar with status dot, name + role, status line, Needs you, New conversation, ⋯. */
export function BotHeader({ meta }: { meta: BotMeta }) {
  const { t } = useT()
  const nav = useNav()
  const paused = meta.group === 'paused'
  return (
    <header className="bp-head">
      <button type="button" className="bp-back" onClick={() => nav.navigate('bots')}>
        ‹ {t('bots.list.title')}
      </button>
      <div className="bp-head-row">
        <span className="bp-avatar-wrap">
          <BotAvatar profile={meta.name} label={meta.displayName} size={42} className="bp-avatar" />
          <span className={`bp-avatar-dot bp-dot-${meta.group}`} aria-hidden="true" />
        </span>
        <div className="bp-head-text">
          <span className="bp-name-line">
            <h1 className="bp-name">{meta.displayName}</h1>
            {meta.role && <span className="bp-role">{meta.role}</span>}
          </span>
          <span className={`bp-status bp-status-${meta.group}`}>
            <span className={`bp-dot bp-dot-${meta.group}`} aria-hidden="true" />
            {meta.statusText}
          </span>
        </div>
        {meta.waiting > 0 && (
          <button type="button" className="bp-wait" onClick={() => nav.navigate('inbox')}>
            {t('bots.row.waiting', { count: meta.waiting })}
          </button>
        )}
        <button type="button" className="bp-new" onClick={() => nav.openSession('', meta.name)}>
          {t('sessions.new')}
        </button>
        <BotActionsMenu bot={{ name: meta.name, displayName: meta.displayName }} paused={paused} placement="header" />
      </div>
    </header>
  )
}
