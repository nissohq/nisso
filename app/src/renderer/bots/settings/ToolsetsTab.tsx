import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { adminErrorText, type Toolset } from '../../../shared/admin'
import { toolsetDesc, toolsetLabel } from '../../../shared/bot-templates'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { Group, Note, Switch } from '../../settings/ui'
import { Chip } from './cardParts'
import { useT } from '../../i18n/I18nProvider'

/** Tools: the bot's configurable toolsets (terminal, browser, web, …) with an on/off switch each. */
export function ToolsetsTab({ cards = false }: { cards?: boolean } = {}) {
  const { t: tr } = useT()
  const { profile } = useManagedProfile()
  const [rows, setRows] = useState<Toolset[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const gen = useRef(0)

  useEffect(() => {
    const g = ++gen.current
    setLoaded(false)
    setFailed(false)
    setError(null)
    window.nisso
      .adminToolsets(profile)
      .then((r) => g === gen.current && (setRows(r ?? []), setFailed(r === null), setLoaded(true)))
      .catch(() => g === gen.current && (setRows([]), setFailed(true), setLoaded(true)))
  }, [profile])

  const toggle = (t: Toolset) => {
    if (pending.has(t.name)) return
    const g = gen.current
    const next = !t.enabled
    const set = (v: boolean) => setRows((rs) => rs.map((x) => (x.name === t.name ? { ...x, enabled: v } : x)))
    const mark = (on: boolean) =>
      setPending((p) => {
        const n = new Set(p)
        if (on) n.add(t.name)
        else n.delete(t.name)
        return n
      })
    setError(null)
    set(next)
    mark(true)
    window.nisso
      .adminSetToolset(t.name, next, profile)
      .catch((e) => {
        if (g !== gen.current) return
        set(!next)
        setError(adminErrorText(e) || tr('manage.failed'))
      })
      .finally(() => g === gen.current && mark(false))
  }

  if (cards) {
    return (
      <>
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
        {failed ? (
          <Note>{tr('common.unavailable')}</Note>
        ) : loaded && rows.length === 0 ? (
          <Note>{tr('bots.toolsets.none')}</Note>
        ) : (
          <Group title={tr('bots.toolsets.title')} desc={tr('manage.newSessions')}>
            {rows.map((t) => {
              const isOpen = open === t.name
              return (
                <div key={t.name}>
                  <div className="st-row bp-tool-row">
                    <span className="bp-chev" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                    <span className="st-row-text">
                      <span className="bp-ov-title">
                        <span className="st-row-label">{toolsetLabel(t.name, tr)}</span>
                        {t.enabled && !t.configured && <Chip tone="warn">{tr('bots.toolsets.keyMissing')}</Chip>}
                        {t.platformLabel && t.platformLabel.toLowerCase() !== 'cli' && <Chip>{t.platformLabel}</Chip>}
                      </span>
                      {toolsetDesc(t.name, tr) && <span className="st-row-desc">{toolsetDesc(t.name, tr)}</span>}
                    </span>
                    <button type="button" className="st-link" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : t.name)}>
                      {isOpen ? tr('bots.toolsets.toolsUp') : tr('bots.toolsets.toolsDown')}
                    </button>
                    <Switch label={tr('bots.toolsets.enabled', { name: toolsetLabel(t.name, tr) })} checked={t.enabled} disabled={pending.has(t.name)} onChange={() => toggle(t)} />
                  </div>
                  {isOpen && (
                    <div className="st-row bp-indent">
                      <span className="bp-mono bp-dim">{tr('bots.toolsets.toolsLabel')} {t.tools.length ? t.tools.join(', ') : '—'}</span>
                    </div>
                  )}
                </div>
              )
            })}
          </Group>
        )}
      </>
    )
  }

  return (
    <div className="mcp">
      <header className="mcp-head">
        <h2 className="skill-title">{tr('bots.section.tools')}</h2>
        <p className="muted-line">{tr('bots.toolsets.intro')}</p>
        {error && (
          <p className="muted-line bs-msg-bad" role="alert">
            {error}
          </p>
        )}
      </header>
      {failed ? (
        <p className="muted-line">{tr('common.unavailable')}</p>
      ) : loaded && rows.length === 0 ? (
        <p className="muted-line">{tr('bots.toolsets.none')}</p>
      ) : (
        <ul className="mcp-list">
          {rows.map((t) => {
            const isOpen = open === t.name
            const Chev = isOpen ? ChevronDown : ChevronRight
            return (
              <li key={t.name} className="mcp-item">
                <div className="mcp-row">
                  <button type="button" className="bs-row-main" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : t.name)}>
                    <Chev size={14} strokeWidth={1.6} aria-hidden />
                    <span className="bs-row-text">
                      <span className="bs-row-title">{toolsetLabel(t.name, tr)}</span>
                      {toolsetDesc(t.name, tr) && <span className="muted-line bs-row-desc">{toolsetDesc(t.name, tr)}</span>}
                    </span>
                    {t.enabled && !t.configured && <span className="mcp-tag bs-warn">{tr('bots.toolsets.keyMissing')}</span>}
                    {t.platformLabel && t.platformLabel !== 'CLI' && <span className="mcp-tag">{t.platformLabel}</span>}
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={t.enabled}
                    aria-label={tr('bots.toolsets.enabled', { name: toolsetLabel(t.name, tr) })}
                    disabled={pending.has(t.name)}
                    className="switch mcp-switch"
                    onClick={() => toggle(t)}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
                {isOpen && (
                  <p className="mcp-tools muted-line">
                    <span className="mcp-tools-label">{tr('bots.toolsets.toolsLabel')}</span>
                    {t.tools.length ? t.tools.map((n) => <span key={n}>{n}</span>) : <span>—</span>}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
