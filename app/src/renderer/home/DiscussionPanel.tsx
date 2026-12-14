import { useEffect, useRef, useState } from 'react'
import { ChatView } from '../chat/ChatView'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

interface Props {
  /** Inbox key of the item to talk through. */
  itemKey: string
  /** Item title, names the pane tab. */
  title: string
  /** Profile -> bot display name. */
  nameOf: (profile: string) => string
  /** Opened to be read: it takes the window's height and the focus. */
  tall?: boolean
  onClose: () => void
}

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; storedId: string; profile: string }

/**
 * The item's discussion with its bot, embedded in the detail: main opens (or seeds) the session,
 * the chat view shares it and streams the bot's reply.
 */
export function DiscussionPanel({ itemKey, title, nameOf, tall, onClose }: Props) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let live = true
    setState({ kind: 'loading' })
    window.nisso
      .inboxDiscussion(itemKey)
      .then((r) => live && setState({ kind: 'ready', storedId: r.storedId, profile: r.profile }))
      .catch((e) => live && setState({ kind: 'error', message: errorText(e) }))
    return () => {
      live = false
    }
  }, [itemKey, attempt])

  const root = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!tall) return
    root.current?.focus({ preventScroll: true })
    root.current?.scrollIntoView?.({ block: 'start' })
  }, [tall])

  const name = state.kind === 'ready' ? nameOf(state.profile) || state.profile : ''

  return (
    <section ref={root} tabIndex={tall ? -1 : undefined} className={`dt-card dt-discuss${tall ? ' dt-discuss-tall' : ''}`} aria-label={t('home.discuss.title')}>
      <div className="dt-discuss-head">
        <h3 className="dt-h">{name ? t('home.discuss.titleWith', { name }) : t('home.discuss.title')}</h3>
        <div className="dt-actions">
          {state.kind === 'ready' && host && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => host.open({ kind: 'chat', sessionId: state.storedId, profile: state.profile, title: t('home.discuss.tabTitle', { title }) })}
            >
              {t('home.discuss.ownTab')}
            </button>
          )}
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
      {state.kind === 'loading' && <p className="muted-line">{t('home.discuss.opening')}</p>}
      {state.kind === 'error' && (
        <>
          <p className="login-error" role="alert">
            {t('home.discuss.failed', { message: state.message })}
          </p>
          <div className="dt-actions">
            <button type="button" className="btn-outline" onClick={() => setAttempt((a) => a + 1)}>
              {t('home.discuss.retry')}
            </button>
          </div>
        </>
      )}
      {state.kind === 'ready' && (
        <div className="dt-discuss-chat">
          <ChatView storedId={state.storedId} profile={state.profile} displayName={name} inPane embedded />
        </div>
      )}
    </section>
  )
}
