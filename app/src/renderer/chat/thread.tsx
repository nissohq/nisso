import { ComposerPrimitive, MessagePrimitive, ThreadPrimitive, useAuiState, type AppendMessage } from '@assistant-ui/react'
import { ArrowUp, Paperclip } from 'lucide-react'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { ProposalCard } from '../projects/ProposalCard'
import { proposalIds } from '../projects/proposalIds'
import { SHARE_PROFILE } from '../../shared/sharing'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { useChatContext, useStranger } from './context'
import { IMAGE_PATH_PREFIX, attachmentName, type TurnInfo } from './model'
import { MessageImage } from './parts/MessageImage'
import { ResultCards } from './parts/ResultCards'
import { SkillLearnedCard, learnedSkills, mergeSkills } from './parts/SkillLearnedCard'
import { AssistantTextPart, TextPart } from './parts/TextPart'
import { ToolImage, type ToolArtifact } from './parts/ToolCard'
import { WorkBlock } from './parts/WorkBlock'
import type { TurnStep } from './parts/TurnSteps'
import { TurnSummary } from './parts/TurnSummary'
import { resultsOf } from './results'
import { splitTurn } from './turnParts'

// What every chat shows alike, a bot's of this machine and a lent one's.

function Typing() {
  const { t } = useT()
  return (
    <div className="typing" role="status" aria-label={t('chat.typing')}>
      <span />
      <span />
      <span />
    </div>
  )
}

function ThreadImage({ image }: { image: string }) {
  const { profile } = useChatContext()
  const isPath = image.startsWith(IMAGE_PATH_PREFIX)
  return (
    <div className="msg-images">
      <MessageImage profile={profile} {...(isPath ? { path: image.slice(IMAGE_PATH_PREFIX.length) } : { url: image })} />
    </div>
  )
}

function UserMessage() {
  const files = useAuiState((st) => (st.message.metadata?.custom as { files?: string[] } | undefined)?.files)
  const pane = useOptionalPaneHost()
  // A file of a lent bot's conversation is on its host's machine.
  const host = useStranger() ? null : pane
  return (
    <MessagePrimitive.Root className="msg msg-user">
      <div className="bubble">
        <MessagePrimitive.Parts components={{ Text: TextPart, Image: ThreadImage }} />
        {files && files.length > 0 && (
          <div className="msg-files">
            {files.map((path) => (
              <button
                key={path}
                type="button"
                className="msg-file"
                title={path}
                disabled={!host}
                onClick={(e) => host?.open({ kind: 'file', path, title: attachmentName(path) }, { newColumn: e.metaKey })}
              >
                <Paperclip size={12} strokeWidth={1.6} aria-hidden />
                <span>{attachmentName(path)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </MessagePrimitive.Root>
  )
}

function stepsOf(content: readonly any[]): TurnStep[] {
  return content
    .filter((p) => p.type === 'tool-call')
    .map((p) => ({
      id: p.toolCallId,
      name: p.toolName,
      summary: p.artifact?.summary,
      durationS: p.artifact?.durationS,
      args: p.args,
      result: p.result,
      isError: p.isError
    }))
}

function Learned({ steps, id }: { steps: TurnStep[]; id: string }) {
  const { profile, skills } = useChatContext()
  const botName = useBotNames()(profile)
  return mergeSkills([...learnedSkills(steps), ...(skills[id] ?? [])]).map((k) => <SkillLearnedCard key={k.name} skill={k} profile={profile} botName={botName} />)
}

/** The projects that the bot proposed in this turn. Never in a guest's conversation. */
function Proposals({ steps }: { steps: TurnStep[] }) {
  const { profile } = useChatContext()
  if (SHARE_PROFILE.test(profile)) return null
  return proposalIds(steps).map((id) => <ProposalCard key={id} id={id} profile={profile} />)
}

function AssistantMessage({ failed }: { failed: boolean }) {
  const { t } = useT()
  const content = useAuiState((st) => st.message.content)
  const running = useAuiState((st) => st.message.status?.type === 'running')
  const createdAt = useAuiState((st) => st.message.createdAt)
  const turn = useAuiState((st) => (st.message.metadata?.custom as { turn?: TurnInfo } | undefined)?.turn)
  const id = useAuiState((st) => st.message.id)
  const { waiting } = useChatContext()
  const stranger = useStranger()
  const steps = stepsOf(content)
  // While the bot waits for an answer, its last text stays out: it is what the user decides on.
  const { work, shown } = splitTurn<any>(content, running && !waiting)
  const toolImages = stranger ? [] : [...new Set(work.map((p) => (p.artifact as ToolArtifact | undefined)?.imagePath))].filter((p): p is string => !!p)
  return (
    <MessagePrimitive.Root className="msg msg-assistant">
      {running && content.length === 0 && <Typing />}
      {shown.map((p, i) =>
        p.type === 'text' ? <AssistantTextPart key={i} text={p.text} running={running} /> : p.type === 'image' ? <ThreadImage key={i} image={p.image} /> : null
      )}
      {toolImages.map((path) => (
        <ToolImage key={path} path={path} />
      ))}
      {!stranger && <Proposals steps={steps} />}
      <ResultCards results={resultsOf(steps)} parts={content as never} />
      <TurnSummary running={running} startedAt={createdAt?.getTime()} turn={turn} steps={steps} details={work.length > 0}>
        <WorkBlock parts={work} running={running} />
      </TurnSummary>
      {!stranger && <Learned steps={steps} id={id} />}
      {failed && <p className="msg-failed">{t('chat.failed')}</p>}
    </MessagePrimitive.Root>
  )
}

const SystemText = ({ text }: { text: string }) => <span>{text}</span>

function SystemMessage() {
  return (
    <MessagePrimitive.Root className="msg msg-system">
      <MessagePrimitive.Parts components={{ Text: SystemText }} />
    </MessagePrimitive.Root>
  )
}

export function Messages() {
  return (
    <ThreadPrimitive.Messages>
      {({ message }) =>
        message.role === 'user' ? (
          <UserMessage />
        ) : message.role === 'system' ? (
          <SystemMessage />
        ) : (
          <AssistantMessage failed={message.status?.type === 'incomplete' && message.status.reason === 'error'} />
        )
      }
    </ThreadPrimitive.Messages>
  )
}

/** Send while the bot works: the text goes into the running turn (`queued`: after it). Hidden with an empty composer or attached files. */
export function SteerSend({ disabled, queued, onSteer }: { disabled: boolean; queued?: boolean; onSteer: () => void }) {
  const { t } = useT()
  const empty = useAuiState((st) => st.composer.isEmpty)
  if (empty || disabled) return null
  return (
    <button type="button" className="composer-send" aria-label={t(queued ? 'chat.send' : 'chat.steer.label')} title={t(queued ? 'chat.send' : 'chat.steer.title')} onClick={onSteer}>
      <ArrowUp size={16} strokeWidth={2} aria-hidden />
    </button>
  )
}

/** Send button: enabled with text OR a ready file; disabled while an upload is still running. */
export function ComposerSend({ blocked, readyCount, loading, onSendFiles }: { blocked: boolean; readyCount: number; loading: boolean; onSendFiles: () => void }) {
  const { t } = useT()
  const empty = useAuiState((st) => st.composer.isEmpty)
  if (empty && readyCount > 0) {
    return (
      <button type="button" className="composer-send" aria-label={t('chat.send')} title={t('chat.send')} disabled={blocked || loading} onClick={onSendFiles}>
        <ArrowUp size={16} strokeWidth={2} aria-hidden />
      </button>
    )
  }
  return (
    <ComposerPrimitive.Send className="composer-send" aria-label={t('chat.send')} title={t('chat.send')} disabled={blocked}>
      <ArrowUp size={16} strokeWidth={2} aria-hidden />
    </ComposerPrimitive.Send>
  )
}

export function textOf(m: AppendMessage): string {
  return m.content
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
}
