import { Circle, Clock, Monitor, Plug, Terminal } from 'lucide-react'

const TELEGRAM_PATH =
  'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z'
const SLACK_PATH =
  'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z'

const NAMES: Record<string, string> = {
  telegram: 'Telegram', slack: 'Slack', cli: 'CLI', tui: 'TUI', gui: 'GUI', cron: 'Cron', api: 'API'
}

export function sourceName(source: string): string {
  return NAMES[source.toLowerCase()] ?? source
}

function Brand({ path, color, size, label }: { path: string; color?: string; size: number; label: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={color ?? 'currentColor'}
      role="img"
      aria-label={label}
    >
      <path d={path} />
    </svg>
  )
}

/** Small logo for a session's source (platform). Inline SVG only, no external requests. */
export function SourceIcon({ source, size = 13 }: { source: string; size?: number }) {
  const key = source.toLowerCase()
  const label = sourceName(source)
  if (key === 'telegram' || key === 'slack') {
    return (
      <span className="sess-src" title={label}>
        {key === 'telegram' ? (
          <Brand path={TELEGRAM_PATH} color="#26a5e4" size={size} label={label} />
        ) : (
          <Brand path={SLACK_PATH} size={size} label={label} />
        )}
      </span>
    )
  }
  const Icon =
    key === 'cli' || key === 'tui' ? Terminal : key === 'gui' ? Monitor : key === 'cron' ? Clock : key === 'api' ? Plug : Circle
  return (
    <span className="sess-src" title={label}>
      <Icon size={size} strokeWidth={1.6} role="img" aria-label={label} />
    </span>
  )
}
