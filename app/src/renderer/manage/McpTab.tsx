import { ChevronDown, ChevronRight } from 'lucide-react'
import type { TFunction } from 'i18next'
import { useEffect, useRef, useState } from 'react'
import { adminErrorText, type McpServer } from '../../shared/admin'
import type { McpPlaceView } from '../../shared/sync'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'
import { useManagedProfile } from './ManagedProfile'
import { Group, Note, Switch } from '../settings/ui'
import { DocToolsSetting } from '../docs/DocToolsSetting'

const EMPTY: McpServer[] = []

/** Collapsed-row summary. `include` wins over `exclude` (like the real filter). */
function toolCount(tools: McpServer['tools'], t: TFunction): string {
  if (tools === null) return t('manage.mcp.all')
  if (tools.include !== null) return t('manage.mcp.count', { count: tools.include.length })
  return t('manage.mcp.excluded', { count: tools.exclude.length })
}

function ToolNames({ tools }: { tools: McpServer['tools'] }) {
  const { t } = useT()
  if (tools === null) return <p className="mcp-tools muted-line">{t('manage.mcp.allAllowed')}</p>
  const allow = tools.include !== null
  const names = tools.include ?? tools.exclude
  return (
    <p className="mcp-tools muted-line">
      <span className="mcp-tools-label">{allow ? t('manage.mcp.allowedLabel') : t('manage.mcp.excludedLabel')}</span>
      {names.length ? names.map((n) => <span key={n}>{n}</span>) : <span>{t('manage.mcp.noTools')}</span>}
    </p>
  )
}

const PREVIEW = 3

/** One line about the tool filter: the first names, "+N" for the rest (everything when `all`). */
function toolSummary(tools: McpServer['tools'], all: boolean, t: TFunction): string {
  if (tools === null) return t('manage.mcp.allAllowed')
  const allow = tools.include !== null
  const names = tools.include ?? tools.exclude
  if (names.length === 0) return allow ? t('manage.mcp.noneAllowed') : t('manage.mcp.allAllowed')
  const shown = all ? names : names.slice(0, PREVIEW)
  const list = shown.join(', ') + (all || names.length <= PREVIEW ? '' : ` +${names.length - PREVIEW}`)
  return allow ? t('manage.mcp.allowedList', { names: list }) : t('manage.mcp.excludedList', { names: list })
}

/** `cards`: the Settings page look (one card of rows; a row opens its full tool list). */
export function McpTab({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const [data, setData] = useState<{ profile: string; rows: McpServer[] } | null>(null)
  const servers = data?.profile === profile ? data.rows : EMPTY
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const gen = useRef(0)
  // Spec 2026-12-12 §9: with a paired VPS, each server's "Only on this Mac" placement (empty without one).
  const [places, setPlaces] = useState<{ profile: string; rows: McpPlaceView[]; here: 'mac' | 'vps' } | null>(null)
  const placeOf = (name: string) => (places?.profile === profile ? places.rows.find((p) => p.server === name) : undefined)

  useEffect(() => {
    const g = ++gen.current
    setLoaded(false)
    setFailed(false)
    setOpen(null)
    setError(null)
    setPending(new Set())
    window.nisso
      .adminMcpServers(profile)
      .then((r) => g === gen.current && (setData({ profile, rows: r ?? [] }), setFailed(r === null), setLoaded(true)))
      .catch(() => g === gen.current && (setData({ profile, rows: [] }), setFailed(true), setLoaded(true)))
    if (cards && window.nisso.syncMcpPlaces) {
      Promise.all([window.nisso.syncMcpPlaces(profile), window.nisso.syncStatus()])
        .then(([rows, st]) => g === gen.current && st.paired && setPlaces({ profile, rows, here: st.here }))
        .catch(() => undefined)
    }
  }, [profile, cards])

  const setMacOnly = (name: string, on: boolean) => {
    const g = gen.current
    setError(null)
    Promise.resolve(window.nisso.syncSetMcpPlace(profile, name, on))
      .then(() => window.nisso.syncMcpPlaces(profile))
      .then((rows) => g === gen.current && setPlaces((p) => (p ? { ...p, rows } : p)))
      .catch((e) => g === gen.current && setError(errorText(e)))
  }

  const toggle = (s: McpServer) => {
    if (pending.has(s.name)) return
    const g = gen.current
    const prev = s.enabled
    const next = !prev
    setError(null)
    const set = (v: boolean) =>
      setData((d) => (d && d.profile === profile ? { ...d, rows: d.rows.map((x) => (x.name === s.name ? { ...x, enabled: v } : x)) } : d))
    const mark = (on: boolean) =>
      setPending((p) => {
        const n = new Set(p)
        if (on) n.add(s.name)
        else n.delete(s.name)
        return n
      })
    set(next)
    mark(true)
    window.nisso
      .adminSetMcpEnabled(s.name, next, profile)
      .catch((e) => {
        if (g !== gen.current) return
        set(prev)
        setError(adminErrorText(e) || t('manage.failed'))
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
          <Note>{t('common.unavailable')}</Note>
        ) : loaded && servers.length === 0 ? (
          <Note>{t('manage.mcp.none')}</Note>
        ) : (
          <Group title={t('manage.mcp.title')}>
            {places?.here === 'mac' && places.profile === profile && places.rows.some((p) => p.suggested) && (
              <Note role="status">{t('manage.mcp.macOnlySuggest', { names: places.rows.filter((p) => p.suggested).map((p) => p.server).join(', ') })}</Note>
            )}
            {servers.map((s) => {
              const isOpen = open === s.name
              return (
                <div key={s.name} className="st-row" title={[s.transport, s.url ?? s.command].filter(Boolean).join(' · ')}>
                  <button type="button" className="st-row-btn st-row-text" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : s.name)}>
                    <span className="st-row-label">{s.name}</span>
                    <span className="st-row-desc">{toolSummary(s.tools, isOpen, t)}</span>
                  </button>
                  {s.source === 'plugin' ? (
                    <span className="st-meta">{t('manage.mcp.plugin')}</span>
                  ) : (
                    <>
                      <span className="st-meta">{toolCount(s.tools, t)}</span>
                      {placeOf(s.name) && places?.here === 'mac' && (
                        <span className="st-meta">
                          <Switch label={t('manage.mcp.macOnlyFor', { name: s.name })} checked={!!placeOf(s.name)?.macOnly} onChange={() => setMacOnly(s.name, !placeOf(s.name)?.macOnly)} />
                          {t('manage.mcp.macOnly')}
                        </span>
                      )}
                      {placeOf(s.name)?.macOnly && places?.here === 'vps' && <span className="st-meta">{t('manage.mcp.macOnlyThere')}</span>}
                      <Switch label={t('manage.mcp.enabledFor', { name: s.name })} checked={s.enabled} disabled={pending.has(s.name)} onChange={() => toggle(s)} />
                    </>
                  )}
                </div>
              )
            })}
          </Group>
        )}
        <DocToolsSetting profile={profile} />
      </>
    )
  }

  return (
    <div className="mcp">
      <header className="mcp-head">
        <h2 className="skill-title">{t('manage.mcp.title')}</h2>
        <p className="muted-line">{t('manage.newSessions')}</p>
        {error && (
          <p className="muted-line" role="alert">
            {error}
          </p>
        )}
      </header>
      {failed ? (
        <p className="muted-line">{t('common.unavailable')}</p>
      ) : loaded && servers.length === 0 ? (
        <p className="muted-line">{t('manage.mcp.none')}</p>
      ) : (
        <ul className="mcp-list">
          {servers.map((s) => {
            const isOpen = open === s.name
            const Chev = isOpen ? ChevronDown : ChevronRight
            const target = s.url ?? s.command ?? ''
            return (
              <li key={s.name} className="mcp-item">
                <div className="mcp-row">
                  <button type="button" className="mcp-main" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : s.name)}>
                    <Chev size={14} strokeWidth={1.6} aria-hidden />
                    <span className="sess-title">{s.name}</span>
                    <span className="mcp-tag">{s.transport}</span>
                    <span className="mcp-target" title={target}>
                      {target}
                    </span>
                    <span className="mcp-count">{toolCount(s.tools, t)}</span>
                  </button>
                  {s.source === 'plugin' ? (
                    <span className="mcp-tag mcp-plugin">{t('manage.mcp.plugin')}</span>
                  ) : (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={s.enabled}
                      aria-label={t('manage.mcp.enabledFor', { name: s.name })}
                      disabled={pending.has(s.name)}
                      title={t('manage.mcp.enabled')}
                      className="switch mcp-switch"
                      onClick={() => toggle(s)}
                    >
                      <span className="switch-knob" />
                    </button>
                  )}
                </div>
                {isOpen && <ToolNames tools={s.tools} />}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
