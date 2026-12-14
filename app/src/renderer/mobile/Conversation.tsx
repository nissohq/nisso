import { useEffect, useRef, useState } from 'react'
import { BotAvatar } from '../bots/BotAvatar'
import { ChatView } from '../chat/ChatView'
import { BotPicker } from '../chat/StartComposer'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { BackBar } from './BackBar'
import { peekFirstMessage, setFirstMessage } from './firstMessage'
import { useKeyboardInset } from './keyboard'

interface Props {
  profile: string
  /** Stored id; undefined = a new conversation. */
  session?: string
  /** Bumps on every link reconnect (resume included): remounts the conversation, which reopens the session. */
  resumeKey: number
  backLabel: string
  onBack: () => void
  /** The new conversation got its id: the route takes it. */
  onCreated: (id: string) => void
  /** A new conversation may still be given to another bot. */
  onPickBot?: (profile: string) => void
}

/** A conversation, full screen. */
export function Conversation({ profile, session, resumeKey, backLabel, onBack, onCreated, onPickBot }: Props) {
  const { t } = useT()
  useKeyboardInset()
  const bots = useBots()
  const name = useBotNames()(profile)
  const [title, setTitle] = useState('')
  const [started, setStarted] = useState(false)
  // A chat created from "new" keeps its mounted view (it may be streaming) when the hash switches to the new id.
  const adopted = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (session !== undefined && session === adopted.current) return
    adopted.current = undefined
    setTitle('')
    setStarted(false)
  }, [session])
  // Home's message. Only the first view sends it: after a reconnect it may already be on its way, so a view mounted
  // later gets it as unsent text and the owner decides.
  const [first] = useState(() => (session ? null : peekFirstMessage(profile)))
  const firstKey = useRef(resumeKey)
  useEffect(() => setFirstMessage(null), [])
  const sends = !!first?.send && resumeKey === firstKey.current
  const keyId = session && adopted.current !== session ? session : 'new'
  const picking = !session && !started && !first?.send && !!onPickBot
  return (
    <div className="m-conv">
      <BackBar
        label={backLabel}
        onBack={onBack}
        title={
          <>
            <BotAvatar profile={profile} label={name} size={30} />
            <span className="m-conv-head">
              <span className="m-conv-title">{title || t('shell.newChat')}</span>
              <span className="m-conv-bot">{name}</span>
            </span>
          </>
        }
      />
      {picking && (
        <div className="m-conv-pick">
          <span>{t('mobile.conv.with')}</span>
          <BotPicker bots={bots} value={profile} onPick={onPickBot} />
        </div>
      )}
      <ChatView
        key={`${keyId}:${resumeKey}`}
        storedId={session ?? null}
        profile={profile}
        displayName={name}
        draft={session ? undefined : first?.text}
        sendDraft={sends}
        start={sends ? first?.start : undefined}
        onStarted={() => setStarted(true)}
        onTitle={setTitle}
        onCreated={(id) => {
          adopted.current = id
          onCreated(id)
        }}
      />
    </div>
  )
}
