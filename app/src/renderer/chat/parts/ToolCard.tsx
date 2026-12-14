import { Brain, ChevronRight, ExternalLink, FileText, Globe, Image, SquareKanban, SquareTerminal, Wrench, type LucideIcon } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { tabFor } from '../../artifacts/links'
import { useOptionalPaneHost } from '../../shell/PaneHost'
import { useChatContext, useStranger } from '../context'
import { translateLive } from '../../../shared/i18n/errors'
import { liveLang } from '../../../shared/i18n/errors'
import { formatNumber } from '../../../shared/i18n/format'

/** Extra tool fields that `toThreadMessageLike` carries in the part's `artifact`. */
export interface ToolArtifact {
  summary?: string
  durationS?: number
  imagePath?: string
}

export function toolIcon(name: string): LucideIcon {
  const n = name.toLowerCase()
  if (/memory|session_search/.test(n)) return Brain
  if (/kanban/.test(n)) return SquareKanban
  if (/terminal|shell|bash|process|exec/.test(n)) return SquareTerminal
  if (/image|vision/.test(n)) return Image
  if (/web|browser|url|http/.test(n)) return Globe
  if (/file|patch/.test(n)) return FileText
  return Wrench
}

const CONTEXT_KEYS = ['command', 'path', 'file_path', 'url', 'query', 'pattern', 'name', 'title', 'prompt', 'task']

/** The collapsed card's one-line context when the server sent no summary. */
export function argsContext(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  const o = args as Record<string, unknown>
  for (const k of CONTEXT_KEYS) if (typeof o[k] === 'string' && o[k]) return o[k] as string
  for (const v of Object.values(o)) if (typeof v === 'string' && v) return v
  return null
}

export function formatDuration(s: number): string {
  return `${s < 10 ? formatNumber(s, liveLang(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : String(Math.round(s))} s`
}

export function pretty(v: unknown): string {
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v)
      if (parsed && typeof parsed === 'object') return JSON.stringify(parsed, null, 2)
    } catch {
      /* plain text */
    }
    return v
  }
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}

const FILE_TOOLS = new Set(['write_file', 'patch', 'read_file'])

/** The local file a file tool worked on, when its path is absolute (or `~/…`) and so can open in a tab. */
export function toolFilePath(toolName: string, args: unknown): string | null {
  if (!FILE_TOOLS.has(toolName) || !args || typeof args !== 'object') return null
  const o = args as Record<string, unknown>
  const p = typeof o.path === 'string' ? o.path : typeof o.file_path === 'string' ? o.file_path : null
  return p && (p.startsWith('/') || p.startsWith('~/')) ? p : null
}

/** An image a tool call made or read; shown outside the closed work block. */
export function ToolImage({ path }: { path: string }) {
  const { profile } = useChatContext()
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    window.nisso
      .chatImage(path, profile)
      .then((u) => live && setSrc(u))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [path, profile])
  const host = useOptionalPaneHost()
  if (!src) return null
  const img = <img className="tool-image" src={src} alt={path.split('/').pop() ?? path} />
  if (!host) return img
  return (
    <button
      type="button"
      className="tool-image-btn"
      title={translateLive('home.detail.open')}
      onClick={(e) => host.open(tabFor({ kind: 'file', path }), { newColumn: e.metaKey })}
    >
      {img}
    </button>
  )
}

export interface ToolCardProps {
  toolName: string
  args?: unknown
  result?: unknown
  isError?: boolean
  artifact?: unknown
  running?: boolean
}

export function ToolCard({ toolName, args, result, isError, artifact, running }: ToolCardProps) {
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const a = (artifact ?? {}) as ToolArtifact
  const Icon = toolIcon(toolName)
  const context = a.summary || argsContext(args)
  const hasArgs = !!args && typeof args === 'object' && Object.keys(args).length > 0
  const host = useOptionalPaneHost()
  const stranger = useStranger()
  const filePath = host && !stranger ? toolFilePath(toolName, args) : null
  return (
    <div className={`tool-card${isError ? ' is-error' : ''}`}>
      <div className="tool-row">
        <button type="button" className="tool-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((o) => !o)}>
          <Icon className="tool-icon" size={14} strokeWidth={1.6} aria-hidden />
          <span className="tool-name">{toolName}</span>
          {context && <span className="tool-context">{context}</span>}
          <span className="tool-meta">
            {running && <span className="tool-spinner" role="status" aria-label={translateLive('kanban.column.running')} />}
            {typeof a.durationS === 'number' && <span>{formatDuration(a.durationS)}</span>}
            <ChevronRight className="chev" size={14} strokeWidth={1.6} aria-hidden />
          </span>
        </button>
        {filePath && host && (
          <button
            type="button"
            className="tool-open"
            aria-label={translateLive('home.detail.open')}
            title={translateLive('home.detail.open')}
            onClick={(e) => host.open(tabFor({ kind: 'file', path: filePath }), { newColumn: e.metaKey })}
          >
            <ExternalLink size={14} strokeWidth={1.6} aria-hidden />
          </button>
        )}
      </div>
      {open && (
        <div id={bodyId} className="tool-body">
          {hasArgs && <pre className="tool-pre">{pretty(args)}</pre>}
          {result !== undefined && <pre className="tool-pre tool-result">{pretty(result)}</pre>}
        </div>
      )}
    </div>
  )
}
