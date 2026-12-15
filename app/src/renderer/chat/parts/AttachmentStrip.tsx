import { Paperclip } from 'lucide-react'
import { useOptionalPaneHost } from '../../shell/PaneHost'
import { linkablePath } from '../../artifacts/links'
import { useStranger } from '../context'
import { basename } from '../../viewers/paths'

interface AnyPart {
  type?: string
  args?: unknown
  result?: unknown
}

function collect(v: unknown, out: Set<string>, depth = 0): void {
  if (typeof v === 'string') {
    if (linkablePath(v)) out.add(v)
  } else if (depth < 3 && Array.isArray(v)) v.forEach((x) => collect(x, out, depth + 1))
  else if (depth < 3 && v && typeof v === 'object') Object.values(v).forEach((x) => collect(x, out, depth + 1))
}

/** File paths a message's tool calls reference (args and result), deduplicated, in order. */
export function filesFromParts(parts: readonly AnyPart[]): string[] {
  const out = new Set<string>()
  for (const p of parts) {
    if (p?.type !== 'tool-call') continue
    collect(p.args, out)
    collect(p.result, out)
  }
  return [...out]
}

// The owner's home is written in full in one place, and as `~` in another.
const short = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+\//, '~/').normalize('NFC')

/**
 * Chips under a message for files its tool calls touched; clicking opens the file in the pane (the file
 * tab / file-service enforces the permission rules, so nothing is validated here). Nothing without a pane host.
 * `shown`: files that the message shows in another way.
 */
export function AttachmentStrip({ parts, shown = [] }: { parts: readonly AnyPart[]; shown?: readonly string[] }) {
  const host = useOptionalPaneHost()
  const stranger = useStranger()
  const without = new Set(shown.map(short))
  const files = filesFromParts(parts).filter((path) => !without.has(short(path)))
  if (!host || stranger || files.length === 0) return null
  return (
    <div className="attachment-strip">
      {files.map((path) => (
        <button
          key={path}
          type="button"
          className="attachment-chip"
          title={path}
          onClick={(e) => host.open({ kind: 'file', path, title: basename(path) }, { newColumn: e.metaKey })}
        >
          <Paperclip size={12} strokeWidth={1.6} aria-hidden />
          <span>{basename(path)}</span>
        </button>
      ))}
    </div>
  )
}
