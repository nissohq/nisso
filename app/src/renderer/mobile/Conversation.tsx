import { useEffect, useMemo, useRef, useState } from 'react'
import { SHARE_PROFILE } from '../../shared/sharing'
import { BotAvatar } from '../bots/BotAvatar'
import { ChatView } from '../chat/ChatView'
import { keepComposer } from '../chat/shelf'
import { BotPicker } from '../chat/StartComposer'
import { freshPlace } from '../dictation/takes'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { HeadProject } from '../projects/HeadProject'
import { useProjects } from '../projects/useProjects'
import { BackBar } from './BackBar'
import { peekFirstMessage, setFirstMessage } from './firstMessage'
import { useKeyboardInset } from './keyboard'
import { isHosted } from './platform'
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
  // Kept here: the view is built again with every reconnect, also while it is being dictated into.
  const given = useRef(first?.start?.dictation)
  const dictation = useMemo(() => (session ? undefined : (given.current ?? freshPlace())), [session])
  useEffect(() => {
    if (session) given.current = undefined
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
  // An upload goes on through a break of the connection, which builds the view again. It ends with the conversation.
  const kept = useMemo(keepComposer, [keyId])
  useEffect(() => kept.files.use(), [kept])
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
              <span className="m-conv-bot">
                <span className="m-conv-bot-name">{name}</span>
                {session && <HeadProject profile={profile} id={session} />}
              </span>
            </span>
          </>
        }
      />
      <ChatView
        key={`${keyId}:${resumeKey}`}
        storedId={session ?? null}
        profile={profile}
        displayName={name}
        draft={session ? undefined : first?.text}
        sendDraft={sends}
        start={sends ? first?.start : picked ? { project: picked } : undefined}
        newProject={session ? undefined : picked}
        // Who and where a new conversation goes stand first in the composer's one row of buttons.
        composerLead={
          canPickBot || canPickProject ? (
            <>
              {canPickBot && <BotPicker bots={bots} value={profile} onPick={onPickBot} />}
              {canPickProject && <ProjectPick value={picked} isLoading={isPending} onChange={onProject ?? setOwnProject} />}
            </>
          ) : undefined
        }
        dictation={dictation}
        kept={kept}
        // In the app a focus brings up the keyboard, over what there is to read.
        autoFocus={!session || !isHosted()}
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
