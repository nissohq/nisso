import { ArrowUp, Settings } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SessionListItem } from '../../../shared/chat'
import { FieldMic } from '../../dictation/MicButton'
import { useStartPlace } from '../../dictation/useChatPlace'
import { useT } from '../../i18n/I18nProvider'
import { previewLine, rowTime, sessionTitle } from '../../sessions/SessionList'
import { useNav } from '../../shell/Nav'
import { BotAvatar } from '../BotAvatar'
import { useBotMeta, useLifecycleMap } from '../page/useBotMeta'
import './bot-home.css'

/** A bot's home (from the Team in the sidebar): a box to start a conversation, the earlier ones under it, and a way
 * to the bot's settings page. Sending opens the new conversation as a chat tab with the message already sent. */
export function BotHome({ name }: { name: string }) {
  const { t } = useT()
  const nav = useNav()
  const { map } = useLifecycleMap()
  const meta = useBotMeta(name, map)
  const [text, setText] = useState('')
  const dictated = useStartPlace(`bot:${name}`)
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    setRows(null)
    setFailed(false)
    Promise.resolve()
      .then(() => window.nisso.sessions({ profile: name }))
      .then((r) => live && setRows(Array.isArray(r) ? r : []))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [name])

  const send = () => {
    const msg = text.trim()
    if (!msg) return
    setText('')
    const start = dictated.leave()
    nav.openSession('', name, msg, true, ...(start.dictation ? [start] : []))
  }

  return (
    <div className="bh">
      <div className="bh-inner">
        <header className="bh-head">
          <BotAvatar profile={name} label={meta.displayName} size={44} />
          <div className="bh-head-text">
            <h1 className="bh-name">{meta.displayName}</h1>
            {meta.role && <p className="bh-role">{meta.role}</p>}
          </div>
          <button type="button" className="bh-settings" onClick={() => nav.openBot(name)}>
            <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
            {t('bots.home.settings')}
          </button>
        </header>

        <div className="bh-box" data-dictate="">
          <textarea
            aria-label={t('bots.home.messageLabel', { name: meta.displayName })}
            className="bh-input"
            rows={3}
            value={text}
            placeholder={t('bots.home.placeholder', { name: meta.displayName })}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send()
              }
            }}
          />
          <div className="bh-box-foot">
            <span className="bh-hint">{t('bots.home.hint')}</span>
            <FieldMic place={dictated.place} />
            <button type="button" className="bh-send" aria-label={t('bots.home.send')} disabled={!text.trim()} onClick={send}>
              <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        </div>

        <section className="bh-list" aria-labelledby="bh-list-h">
          <h2 id="bh-list-h" className="bh-list-h">
            {t('bots.home.earlier')}
          </h2>
          {failed ? (
            <p className="bh-empty">{t('bots.home.loadFailed')}</p>
          ) : rows === null ? (
            <p className="bh-empty" role="status">
              {t('bots.home.loading')}
            </p>
          ) : rows.length === 0 ? (
            <p className="bh-empty">{t('bots.home.none')}</p>
          ) : (
            rows.map((r) => (
              <button key={r.id} type="button" className="bh-row" onClick={() => nav.openSession(r.id, r.profile || name)}>
                <span className="bh-row-text">
                  <span className="bh-row-title">{sessionTitle(r)}</span>
                  {previewLine(r) && <span className="bh-row-prev">{previewLine(r)}</span>}
                </span>
                <span className="bh-row-time">{rowTime(r.lastActive)}</span>
              </button>
            ))
          )}
        </section>
      </div>
    </div>
  )
}
