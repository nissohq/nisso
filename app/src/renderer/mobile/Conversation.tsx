import { useEffect, useRef, useState } from 'react'
import { SHARE_PROFILE } from '../../shared/sharing'
import { BotAvatar } from '../bots/BotAvatar'
import { ChatView } from '../chat/ChatView'
import { BotPicker } from '../chat/StartComposer'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { ProjectChip } from '../projects/ProjectChip'
import { useProjects } from '../projects/useProjects'
import { BackBar } from './BackBar'
import { peekFirstMessage, setFirstMessage } from './firstMessage'
import { useKeyboardInset } from './keyboard'
import { ProjectPick } from './projects/ProjectPick'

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
  /** The project of a new conversation, as its address keeps it. */
  project?: string
  /** The address takes the project picked for a new conversation; left out, the screen keeps it. */
  onProject?: (id: string | null) => void
}

/** A conversation, full screen. */
export function Conversation({ profile, session, resumeKey, backLabel, onBack, onCreated, onPickBot, project, onProject }: Props) {
  const { t } = useT()
  useKeyboardInset()
  const bots = useBots()
  const name = useBotNames()(profile)
  const { enabled: hasProjects, loaded: projectsLoaded, isMissing, byId } = useProjects()
  const [title, setTitle] = useState('')
  const [started, setStarted] = useState(false)
  // Home's message. Only the first view sends it: after a reconnect it may already be on its way, so a view mounted
  // later gets it as unsent text and the owner decides.
  const [first] = useState(() => (session ? null : peekFirstMessage(profile)))
  const [ownProject, setOwnProject] = useState<string | null>(() => first?.start?.project ?? null)
  // A chat created from "new" keeps its mounted view (it may be streaming) when the hash switches to the new id.
  const adopted = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (session !== undefined && session === adopted.current) return
    adopted.current = undefined
    setTitle('')
    setStarted(false)
    if (session === undefined && !onProject) setOwnProject(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session])
  const firstKey = useRef(resumeKey)
  useEffect(() => setFirstMessage(null), [])
  const sends = !!first?.send && resumeKey === firstKey.current
  // It belongs to the conversation, also when there is nothing to send yet.
  // With an address it alone says the project (the owner may have cleared the one Home brought); a message from Home
  // that waits to be sent keeps its own, as nothing here can change it.
  const wanted = !onProject ? ownProject : first?.send ? (first.start?.project ?? null) : (project ?? null)
  // An address may name one that was archived or deleted since; until the projects are known it is shown as loading.
  const isPending = !!wanted && !projectsLoaded && !isMissing
  const picked = wanted && (isPending || byId(wanted)?.archived === false) ? wanted : null
  const keyId = session && adopted.current !== session ? session : 'new'
  const isFresh = !session && !started && !first?.send
  const canPickProject = isFresh && (hasProjects || isPending) && !SHARE_PROFILE.test(profile)
  const canPickBot = isFresh && !!onPickBot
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
      >
        {session && <ProjectChip profile={profile} id={session} />}
      </BackBar>
      {(canPickBot || canPickProject) && (
        <div className="m-conv-pick">
          {canPickBot && (
            <span className="m-conv-pick-bot">
              <span>{t('mobile.conv.with')}</span>
              <BotPicker bots={bots} value={profile} onPick={onPickBot} />
            </span>
          )}
          {canPickProject && <ProjectPick value={picked} isLoading={isPending} onChange={onProject ?? setOwnProject} />}
        </div>
      )}
      <ChatView
        key={`${keyId}:${resumeKey}`}
        storedId={session ?? null}
        profile={profile}
        displayName={name}
        draft={session ? undefined : first?.text}
        sendDraft={sends}
        start={sends ? first?.start : picked ? { project: picked } : undefined}
        newProject={session ? undefined : picked}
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
