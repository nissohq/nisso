import { AssistantRuntimeProvider, ComposerPrimitive, useExternalStoreRuntime, type AppendMessage } from '@assistant-ui/react'
import { Check, ChevronDown } from 'lucide-react'
import { useRef, useState } from 'react'
import type { BotName } from '../../shared/home'
import { isRemote, remoteBot } from '../../shared/sharing-guest'
import { BotAvatar } from '../bots/BotAvatar'
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover'
import { FieldMic } from '../dictation/MicButton'
import { useStartPlace } from '../dictation/useChatPlace'
import { GuestAvatar } from '../guest/parts'
import { hostOf, reachOf, useGuestConnections, useRemoteBot } from '../guest/useGuest'
import { SHORT_KEY } from '../guest/words'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { lendingHosts, usePrimaryBot } from '../hooks/usePrimaryBot'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { ProjectPick } from '../mobile/projects/ProjectPick'
import { ProjectPicker } from '../projects/ProjectPicker'
import { useNav } from '../shell/Nav'
import { AttachButton, AttachChips } from './ComposerAttach'
import { ComposerMore, moreAttr } from './ComposerMore'
import { ComposerTools } from './ComposerTools'
import { ContextMeter } from './ContextMeter'
import { APP_ICONS, isCommandOf, leadingSlash, SlashMenu, useSlashCatalog } from './SlashMenu'
import { toThreadMessageLike, type ChatMessage } from './model'
import { useAttachments } from './shelf'
import { ComposerSend, textOf } from './thread'
import './chat.css'
import './start-composer.css'

/** The main agent: it hands the work to the right bot. A new task goes to the primary bot, which it is until the owner chooses another. */
const ORCHESTRATOR = 'default'
const NO_MESSAGES: ChatMessage[] = []

const nameIn = (bots: readonly BotName[], profile: string) => botNamesOf(bots)(profile)

/** `lent`: the bots that others lent to this machine can be picked too. */
export function BotPicker({ bots, value, onPick, lent, disabled, label }: { bots: readonly BotName[]; value: string; onPick: (profile: string) => void; lent?: boolean; disabled?: boolean; label?: string }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const primary = usePrimaryBot()
  const remote = useRemoteBot(value)
  const isLent = isRemote(value)
  const rows = [...new Set([primary, ORCHESTRATOR, ...bots.map((b) => b.name)])]
  const name = isLent ? remote.name : nameIn(bots, value)
  // The phone's composer is compact: the bot is a text button there, with a slightly larger picture.
  const avatar = isMobile() ? 20 : 18
  const pick = (id: string) => {
    setOpen(false)
    onPick(id)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="sc-bot" disabled={disabled} aria-label={label ? `${label}: ${name}` : t('home.today.pickBot', { name })}>
          {isLent ? <GuestAvatar bot={remote.bot ?? { name, avatar: null }} size={avatar} /> : <BotAvatar profile={value} label={name} size={avatar} />}
          <span className="sc-bot-name">{name}</span>
          <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="sc-menu" aria-label={t('home.today.bots')}>
        {rows.map((p) => (
          <button key={p} type="button" className="sc-row" aria-pressed={p === value} onClick={() => pick(p)}>
            <BotAvatar profile={p} label={nameIn(bots, p)} size={20} />
            <span className="sc-row-name">{nameIn(bots, p)}</span>
            {p === ORCHESTRATOR && <span className="sc-row-role">{t('home.today.orchestrator')}</span>}
            {p === value && <Check size={14} strokeWidth={2} aria-hidden="true" />}
          </button>
        ))}
        {lent && <LentRows value={value} onPick={pick} />}
      </PopoverContent>
    </Popover>
  )
}

/** A group for each host, with the bots it lent. One that cannot be written to now says why. */
function LentRows({ value, onPick }: { value: string; onPick: (profile: string) => void }) {
  const { t } = useT()
  const { list } = useGuestConnections()
  return lendingHosts(list).map((c) => {
    const title = t('guest.hostGroup', { host: hostOf(c) })
    return (
      <div key={c.id} role="group" aria-label={title} className="sc-group">
        <div className="sc-group-label">{title}</div>
        {c.bots.map((b) => {
          const id = remoteBot(c.id, b.share)
          const reach = reachOf(c, b, true)
          const why = reach === 'live' || reach === 'gone' ? null : t(reach === 'stopped' ? 'guest.short.stopped' : reach === 'quota' ? 'guest.short.quota' : SHORT_KEY[reach])
          return (
            <button key={id} type="button" className="sc-row" aria-pressed={id === value} disabled={why !== null} onClick={() => onPick(id)}>
              <GuestAvatar bot={b} size={20} />
              <span className="sc-row-name">{b.name}</span>
              {why && <span className="sc-row-role">{why}</span>}
              {id === value && <Check size={14} strokeWidth={2} aria-hidden="true" />}
            </button>
          )
        })}
      </div>
    )
  })
}

/** Who a new conversation is with, in its composer: own bots and lent ones. */
export function ChatBotPicker({ value, onPick, disabled }: { value: string; onPick: (profile: string) => void; disabled?: boolean }) {
  const { t } = useT()
  return <BotPicker lent bots={useBots()} value={value} onPick={(id) => id !== value && onPick(id)} disabled={disabled} label={t('chat.pickBot')} />
}

/** The chat's composer for a conversation that does not exist yet (Home): the same commands, files and model
 * choice, plus who gets the task. Sending opens the conversation as a chat tab with everything picked here.
 * `project`: the one that is picked at first; left out, no project can be chosen. */
export function StartComposer({ project, placeholder }: { project?: string | null; placeholder?: string } = {}) {
  const { t } = useT()
  const nav = useNav()
  const bots = useBots()
  const primary = usePrimaryBot()
  /** Only for this conversation. */
  const [picked, setPicked] = useState<string | null>(null)
  const target = picked ?? primary
  const [projectId, setProjectId] = useState(project ?? null)
  const [openToken, setOpenToken] = useState(0)
  const [more, setMore] = useState(false)
  const model = useRef<{ of: string; model: string } | null>(null)
  const dictated = useStartPlace(`start:${project ?? ''}`)
  const att = useAttachments(target)
  const catalog = useSlashCatalog(target, null)
  const { isPending: pendingUploads, ready } = att

  const start = (text: string) => {
    if (pendingUploads || (!text.trim() && ready === 0)) return
    const files = att.handOver()
    const command = isCommandOf(catalog, text)
    nav.openSession('', target, text, true, {
      ...(files.length ? { files } : {}),
      ...(model.current?.of === target ? { model: model.current.model } : {}),
      ...(command ? { command } : {}),
      ...(projectId ? { project: projectId } : {}),
      ...dictated.leave()
    })
  }
  const runtime = useExternalStoreRuntime({
    messages: NO_MESSAGES,
    convertMessage: toThreadMessageLike,
    onNew: async (m: AppendMessage) => start(textOf(m))
  })
  const pick = (profile: string) => {
    model.current = null // the next bot has its own models
    setPicked(profile)
  }
  const label = t('home.today.messageLabel')

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ComposerPrimitive.TriggerPopoverRoot>
        <ComposerPrimitive.Root
          className="composer start-composer"
          data-dictate=""
          {...moreAttr(more)}
          onKeyDown={(e) => {
            if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'm') {
              e.preventDefault()
              setOpenToken((n) => n + 1)
            }
          }}
        >
          <SlashMenu
            matcher={leadingSlash}
            app={[{ name: t('chat.cmd.modelName'), description: t('chat.cmd.model'), icon: APP_ICONS.model, run: () => (setMore(true), setOpenToken((n) => n + 1)) }]}
            engine={catalog}
            onEngine={(cmd) => {
              if (cmd.takesArg) runtime.thread.composer.setText(`/${cmd.name} `)
              else start(`/${cmd.name}`)
            }}
          />
          <AttachChips items={att.items} error={att.error} onRemove={att.remove} />
          <ComposerPrimitive.Input
            className="composer-input"
            placeholder={placeholder ?? t('home.today.placeholder')}
            aria-label={label}
            rows={1}
            maxRows={8}
            submitMode="enter"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
              if (pendingUploads) e.preventDefault()
              else if (ready > 0 && !e.currentTarget.value.trim()) {
                e.preventDefault()
                start('')
              }
            }}
          />
          <div className="composer-bar">
            <BotPicker bots={bots} value={target} onPick={pick} />
            {/* The phone's row has room for the project's folder only; it is picked in a sheet there. */}
            {project !== undefined && (isMobile() ? <ProjectPick value={projectId} onChange={setProjectId} /> : <ProjectPicker value={projectId} onChange={setProjectId} allowNone />)}
            <ComposerMore open={more} onToggle={() => setMore(!more)} />
            <AttachButton onFiles={(f) => (setMore(false), void att.add(f))} />
            <ComposerTools
              key={target}
              profile={target}
              profileLabel={target === ORCHESTRATOR ? t('chat.defaultProfile') : nameIn(bots, target)}
              openToken={openToken}
              renderContext={(w) => <ContextMeter storedId={null} fallbackWindow={w} refreshKey={0} />}
              hasSession={false}
              onModelChosen={(m) => {
                model.current = m ? { of: target, model: m } : null
              }}
            />
            <FieldMic place={dictated.place} />
            <ComposerSend blocked={pendingUploads} readyCount={ready} loading={false} onSendFiles={() => start('')} />
          </div>
        </ComposerPrimitive.Root>
      </ComposerPrimitive.TriggerPopoverRoot>
    </AssistantRuntimeProvider>
  )
}
