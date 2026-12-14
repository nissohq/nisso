import { useEffect, useState } from 'react'
import type { ChatUsage, ContextBreakdownData } from '../../shared/chat'
import { ContextBreakdown, type ContextSegment } from '../components/assistant-ui/elements/context-breakdown'
import {
  ContextDisplayContent,
  ContextDisplayRingPercent,
  ContextDisplayRingVisual,
  ContextDisplayRoot,
  ContextDisplayTrigger
} from '../components/assistant-ui/elements/context-display'
import { formatTokenCount } from '../components/assistant-ui/utils/tokens'
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover'
import { useT } from '../i18n/I18nProvider'

/** Category id (agent/context_breakdown.py) → dot / bar tint. */
const TINTS: Record<string, string> = {
  system_prompt: 'bg-zinc-500',
  tool_definitions: 'bg-sky-500',
  rules: 'bg-violet-500',
  skills: 'bg-emerald-500',
  mcp: 'bg-amber-500',
  subagent_definitions: 'bg-pink-500',
  memory: 'bg-teal-500',
  conversation: 'bg-blue-600'
}

interface Props {
  /** null = a new conversation: no session to ask yet, the ring shows 0%. */
  storedId: string | null
  /** The model's context window from the model info; the session's own number wins once known. */
  fallbackWindow: number
  /** Bumped when a turn ends: the occupancy is read again. */
  refreshKey: number
}

/** The composer's context ring (assistant-ui Context Display); a click opens the breakdown (Context Breakdown). */
export function ContextMeter({ storedId, fallbackWindow, refreshKey }: Props) {
  const { t } = useT()
  const [usage, setUsage] = useState<ChatUsage | null>(null)
  const [open, setOpen] = useState(false)
  const [breakdown, setBreakdown] = useState<ContextBreakdownData | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setUsage(null)
    setBreakdown(null)
  }, [storedId])

  useEffect(() => {
    if (!storedId) return
    let live = true
    window.nisso
      .chatUsage(storedId)
      .then((u) => live && setUsage(u))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [storedId, refreshKey])

  useEffect(() => {
    if (!open || !storedId) return
    let live = true
    setFailed(false)
    window.nisso
      .chatContextBreakdown(storedId)
      .then((b) => live && setBreakdown(b))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [open, storedId, refreshKey])

  const window_ = usage?.contextMax || breakdown?.contextMax || fallbackWindow
  if (!window_) return null
  const used = usage?.contextUsed ?? 0
  const segments: ContextSegment[] = (breakdown?.categories ?? [])
    .filter((c) => c.tokens > 0)
    .map((c) => ({ label: c.label, tokens: c.tokens, tint: TINTS[c.id] ?? 'bg-slate-400' }))
  const stats = usage
    ? [
        usage.output ? t('chat.ctx.output', { n: formatTokenCount(usage.output) }) : '',
        usage.cacheHitPct !== undefined ? `Cache ${usage.cacheHitPct}%` : '',
        usage.calls ? t('chat.ctx.calls', { count: usage.calls }) : '',
        usage.compressions ? t('chat.ctx.compressions', { n: usage.compressions }) : ''
      ].filter(Boolean)
    : []

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ContextDisplayRoot
        modelContextWindow={window_}
        usage={{ totalTokens: used, inputTokens: usage?.input, outputTokens: usage?.output, reasoningTokens: usage?.reasoning }}
        resetKey={storedId ?? 'new'}
      >
        <PopoverTrigger asChild>
          <ContextDisplayTrigger className="composer-ctx gap-1.5 px-1.5 py-1 text-xs" aria-label={t('chat.ctx.label')} aria-expanded={open}>
            <ContextDisplayRingVisual />
            <ContextDisplayRingPercent />
          </ContextDisplayTrigger>
        </PopoverTrigger>
        {!open && <ContextDisplayContent side="top" />}
      </ContextDisplayRoot>
      <PopoverContent side="top" align="end" sideOffset={8} className="ctx-pop w-80 overflow-hidden rounded-2xl p-0" aria-label={t('chat.ctx.breakdown')}>
        {!storedId ? (
          <p className="ctx-pop-note">{t('chat.ctx.afterFirst')}</p>
        ) : failed ? (
          <p className="ctx-pop-note">{t('chat.ctx.unavailable')}</p>
        ) : !breakdown ? (
          <p className="ctx-pop-note">{t('chat.ctx.counting')}</p>
        ) : (
          <ContextBreakdown segments={segments} limit={window_} className="max-w-none rounded-none border-0" />
        )}
        {(stats.length > 0 || breakdown?.estimated) && (
          <div className="ctx-pop-foot">
            {stats.map((s) => (
              <span key={s}>{s}</span>
            ))}
            {breakdown?.estimated && <span title={t('chat.ctx.estimatedTitle')}>{t('chat.ctx.estimated')}</span>}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
