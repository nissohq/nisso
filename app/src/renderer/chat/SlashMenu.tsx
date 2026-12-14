import { ComposerPrimitive, defaultDirectiveFormatter, type TriggerAdapter, type TriggerItem } from '@assistant-ui/react'
import {
  BookOpen,
  Columns2,
  Cpu,
  History,
  Info,
  MessageSquarePlus,
  Puzzle,
  Settings2,
  Sparkles,
  SquareTerminal,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SlashCommandInfo } from '../../shared/chat'
import { useT } from '../i18n/I18nProvider'
import { IDENTITY } from '../../shared/identity'

/** Commands the app runs itself; the engine ones come from `commands.catalog`. */
export interface AppCommand {
  name: string
  description: string
  icon: LucideIcon
  run: () => void
}

export const APP_CATEGORY = 'App'

/** Category ids from main (`main/chat/slash.ts`); an unknown engine category keeps its own name. */
const CATEGORY_ICONS: Record<string, LucideIcon> = {
  session: History,
  configuration: Settings2,
  info: Info,
  tools: Wrench,
  plugins: Puzzle,
  user: SquareTerminal,
  skills: BookOpen
}
const CATEGORY_LABEL_KEYS: Record<string, string> = {
  session: 'chat.slash.category.session',
  configuration: 'chat.slash.category.configuration',
  info: 'chat.slash.category.info',
  tools: 'chat.slash.category.tools',
  plugins: 'chat.slash.category.plugins',
  user: 'chat.slash.category.user',
  skills: 'chat.slash.category.skills'
}

/** Engine commands for a profile / session; [] until loaded or when the gateway is unreachable. */
export function useSlashCatalog(profile: string, storedId: string | null): SlashCommandInfo[] {
  const [list, setList] = useState<SlashCommandInfo[]>([])
  useEffect(() => {
    let live = true
    try {
      window.nisso
        .chatCommands(profile, storedId ?? undefined)
        .then((l) => live && setList(Array.isArray(l) ? l : []))
        .catch(() => {})
    } catch {
      /* preload without the method (older test doubles) */
    }
    return () => {
      live = false
    }
  }, [profile, storedId])
  return list
}

/** `/name …` where name is an engine command or skill (a path like /Users/… is not). */
export function isCommandOf(catalog: readonly SlashCommandInfo[], text: string): boolean {
  const m = /^\/(\S+)/u.exec(text.trim())
  return !!m && catalog.some((c) => c.name === m[1])
}

/** Slash commands fire only for a "/" at index 0 of the input (paths like /Users/... mid-message must not open them). */
export const leadingSlash = (text: string, triggerChar: string, cursor: number) => {
  if (!text.startsWith(triggerChar)) return null
  const head = text.slice(0, cursor)
  if (/\s/u.test(head)) return null
  return { query: head.slice(triggerChar.length), offset: 0, endOffset: cursor }
}

interface Entry {
  name: string
  description: string
  category: string
  hint?: string
  takesArg?: boolean
  kind: 'app' | 'command' | 'skill'
}

/** Name prefix > name substring > description match; category order is kept so the groups stay together. */
export function rankCommands(entries: Entry[], query: string): Entry[] {
  const q = query.trim().toLowerCase()
  if (!q) return entries
  const score = (e: Entry) => {
    const n = e.name.toLowerCase()
    if (n === q) return 0
    if (n.startsWith(q)) return 1
    if (n.includes(q)) return 2
    if (e.description.toLowerCase().includes(q)) return 3
    return -1
  }
  const order = new Map<string, number>()
  for (const e of entries) if (!order.has(e.category)) order.set(e.category, order.size)
  const hits = entries.map((e, i) => ({ e, i, s: score(e) })).filter((x) => x.s >= 0)
  // Groups stay together (one header each); the group with the best match comes first.
  const best = new Map<string, number>()
  for (const x of hits) best.set(x.e.category, Math.min(best.get(x.e.category) ?? 9, x.s))
  const g = (x: { e: Entry }) => best.get(x.e.category)! * 1000 + order.get(x.e.category)!
  return hits.sort((a, b) => g(a) - g(b) || a.s - b.s || a.i - b.i).map((x) => x.e)
}

const toItem = (e: Entry): TriggerItem => ({
  id: `${e.kind}:${e.name}`,
  type: e.kind,
  label: `/${e.name}`,
  description: e.description,
  metadata: { name: e.name, category: e.category, kind: e.kind, hint: e.hint ?? '', takesArg: !!e.takesArg }
})

interface Props {
  app: AppCommand[]
  engine: SlashCommandInfo[]
  /** An engine command / skill was picked. */
  onEngine: (cmd: SlashCommandInfo) => void
  matcher: (text: string, triggerChar: string, cursor: number) => { query: string; offset: number; endOffset: number } | null
}

/** The `/` popover: every app and engine command, grouped, searchable by name and description. */
export function SlashMenu({ app, engine, onEngine, matcher }: Props) {
  const { t } = useT()
  const entries = useMemo<Entry[]>(
    () => [
      ...app.map((a) => ({ name: a.name, description: a.description, category: APP_CATEGORY, kind: 'app' as const })),
      ...engine.map((h) => ({ name: h.name, description: h.description, category: h.category, hint: h.hint, takesArg: h.takesArg, kind: h.kind }))
    ],
    [app, engine]
  )
  const appRef = useRef(app)
  appRef.current = app
  const engineRef = useRef(engine)
  engineRef.current = engine
  const onEngineRef = useRef(onEngine)
  onEngineRef.current = onEngine

  // Empty categories(): the popover goes straight to the (grouped) list instead of a category drill-down.
  const adapter = useMemo<TriggerAdapter>(
    () => ({
      categories: () => [],
      categoryItems: () => [],
      search: (query: string) => rankCommands(entries, query).map(toItem)
    }),
    [entries]
  )

  const execute = (item: TriggerItem) => {
    const name = String(item.metadata?.name ?? '')
    if (item.type === 'app') appRef.current.find((a) => a.name === name)?.run()
    else {
      const cmd = engineRef.current.find((h) => h.name === name)
      if (cmd) onEngineRef.current(cmd)
    }
  }

  return (
    <ComposerPrimitive.TriggerPopover char="/" matcher={matcher} adapter={adapter} className="slash-menu" aria-label={t('chat.slash.label')}>
      <ComposerPrimitive.TriggerPopover.Action formatter={defaultDirectiveFormatter} onExecute={execute} removeOnExecute />
      <SlashList app={app} />
    </ComposerPrimitive.TriggerPopover>
  )
}

function SlashList({ app }: { app: AppCommand[] }) {
  const { t } = useT()
  const listRef = useRef<HTMLDivElement>(null)
  // Keyboard navigation moves `data-highlighted`; keep that row in view.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const mo = new MutationObserver(() => {
      const row = el.querySelector<HTMLElement>('[data-highlighted]')
      row?.scrollIntoView?.({ block: 'nearest' })
    })
    mo.observe(el, { attributes: true, subtree: true, attributeFilter: ['data-highlighted'] })
    return () => mo.disconnect()
  })
  return (
    <ComposerPrimitive.TriggerPopoverItems aria-label={t('chat.slash.label')}>
        {(items) => (
          <>
          <div className="slash-list" ref={listRef}>
            {items.length === 0 && <p className="slash-empty">{t('chat.slash.none')}</p>}
            {items.map((item, index) => {
              const category = String(item.metadata?.category ?? '')
              const head = index === 0 || items[index - 1].metadata?.category !== category
              const name = String(item.metadata?.name ?? '')
              const hint = String(item.metadata?.hint ?? '')
              const Icon =
                item.type === 'app' ? (app.find((a) => a.name === name)?.icon ?? Sparkles) : (CATEGORY_ICONS[category] ?? SquareTerminal)
              return (
                <div key={item.id} className="slash-row-wrap">
                  {head && (
                    <div className="slash-group" role="presentation">
                      {category === APP_CATEGORY ? IDENTITY.productName : Object.hasOwn(CATEGORY_LABEL_KEYS, category) ? t(CATEGORY_LABEL_KEYS[category]) : category}
                    </div>
                  )}
                  <ComposerPrimitive.TriggerPopoverItem item={item} index={index} className="slash-row">
                    <span className={`slash-ico slash-ico-${item.type}`} aria-hidden>
                      <Icon size={14} strokeWidth={1.7} />
                    </span>
                    <span className="slash-main">
                      <span className="slash-name">
                        {item.label}
                        {hint && <span className="slash-hint">{hint.replace(new RegExp(`^/${name}\\s*`), '')}</span>}
                      </span>
                      {item.description && <span className="slash-desc">{item.description}</span>}
                    </span>
                    {item.metadata?.takesArg ? <span className="slash-tag">{t('chat.slash.takesArg')}</span> : null}
                  </ComposerPrimitive.TriggerPopoverItem>
                </div>
              )
            })}
          </div>
            <div className="slash-foot" aria-hidden>
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> {t('chat.slash.pick')}
              </span>
              <span>
                <kbd>↵</kbd> {t('chat.slash.run')}
              </span>
              <span>
                <kbd>esc</kbd> {t('chat.slash.close')}
              </span>
            </div>
          </>
        )}
      </ComposerPrimitive.TriggerPopoverItems>
  )
}

export const APP_ICONS = { new: MessageSquarePlus, model: Cpu, column: Columns2 }
