import { AssistantRuntimeProvider, ComposerPrimitive, useExternalStoreRuntime, type AppendMessage } from '@assistant-ui/react'
import { Check, ChevronDown } from 'lucide-react'
import { useRef, useState } from 'react'
import type { BotName } from '../../shared/home'
import { BotAvatar } from '../bots/BotAvatar'
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { usePrimaryBot } from '../hooks/usePrimaryBot'
import { useT } from '../i18n/I18nProvider'
import { ProjectPicker } from '../projects/ProjectPicker'
import { useNav } from '../shell/Nav'
import { AttachButton, AttachChips, useAttachments } from './ComposerAttach'
import { ComposerMore, moreAttr } from './ComposerMore'
import { ComposerTools } from './ComposerTools'
import { ContextMeter } from './ContextMeter'
import { APP_ICONS, isCommandOf, leadingSlash, SlashMenu, useSlashCatalog } from './SlashMenu'
import { toThreadMessageLike, type ChatMessage } from './model'
import { ComposerSend, textOf } from './thread'
import './chat.css'
import './start-composer.css'

/** The main agent: it hands the work to the right bot. A new task goes to the primary bot, which it is until the owner chooses another. */
const ORCHESTRATOR = 'default'
const NO_MESSAGES: ChatMessage[] = []

const nameIn = (bots: readonly BotName[], profile: string) => botNamesOf(bots)(profile)

export function BotPicker({ bots, value, onPick }: { bots: readonly BotName[]; value: string; onPick: (profile: string) => void }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const primary = usePrimaryBot()
  const rows = [...new Set([primary, ORCHESTRATOR, ...bots.map((b) => b.name)])]
  const name = nameIn(bots, value)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="sc-bot" aria-label={t('home.today.pickBot', { name })}>
          <BotAvatar profile={value} label={name} size={18} />
          <span className="sc-bot-name">{name}</span>
          <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="sc-menu" aria-label={t('home.today.bots')}>
        {rows.map((p) => (
          <button key={p} type="button" className="sc-row" aria-pressed={p === value} onClick={() => (onPick(p), setOpen(false))}>
            <BotAvatar profile={p} label={nameIn(bots, p)} size={20} />
            <span className="sc-row-name">{nameIn(bots, p)}</span>
            {p === ORCHESTRATOR && <span className="sc-row-role">{t('home.today.orchestrator')}</span>}
            {p === value && <Check size={14} strokeWidth={2} aria-hidden="true" />}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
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
  const att = useAttachments(target)
  const catalog = useSlashCatalog(target, null)
  const pendingUploads = att.items.some((a) => !a.path)
  const ready = att.items.flatMap((a) => (a.path ? [{ name: a.name, path: a.path }] : []))

  const start = (text: string) => {
    if (pendingUploads || (!text.trim() && ready.length === 0)) return
    const command = isCommandOf(catalog, text)
    nav.openSession('', target, text, true, {
      ...(ready.length > 0 ? { files: ready } : {}),
      ...(model.current?.of === target ? { model: model.current.model } : {}),
      ...(command ? { command } : {}),
      ...(projectId ? { project: projectId } : {})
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
              else if (ready.length > 0 && !e.currentTarget.value.trim()) {
                e.preventDefault()
                start('')
              }
            }}
          />
          <div className="composer-bar">
            <BotPicker bots={bots} value={target} onPick={pick} />
            {project !== undefined && <ProjectPicker value={projectId} onChange={setProjectId} allowNone />}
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
            <ComposerSend blocked={pendingUploads} readyCount={ready.length} loading={false} onSendFiles={() => start('')} />
          </div>
        </ComposerPrimitive.Root>
      </ComposerPrimitive.TriggerPopoverRoot>
    </AssistantRuntimeProvider>
  )
}
