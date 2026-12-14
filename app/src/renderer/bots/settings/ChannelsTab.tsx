import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { adminErrorText, type MessagingPlatform } from '../../../shared/admin'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { useReportUnsaved } from '../../manage/UnsavedEdits'
import { isMobile } from '../../mobile/platform'
import { Btn, Note, Switch } from '../../settings/ui'
import { Chip, Stack } from './cardParts'
import type { RelativeT } from '../../../shared/i18n/format'
import { useT } from '../../i18n/I18nProvider'

const STATE_KEYS: Record<string, string> = {
  connected: 'bots.channelState.connected',
  connecting: 'bots.channelState.connecting',
  disconnected: 'bots.channelState.disconnected',
  startup_failed: 'bots.channelState.startupFailed',
  fatal: 'bots.channelState.fatal',
  disabled: 'bots.channelState.disabled',
  not_configured: 'bots.channelState.notConfigured'
}

function stateText(p: MessagingPlatform, tr: RelativeT): { text: string; tone: 'ok' | 'bad' | 'dim' } {
  if (!p.enabled) return { text: p.configured ? tr('bots.channelState.disabled') : tr('bots.channelState.notConfigured'), tone: 'dim' }
  if (!p.configured) return { text: tr('bots.channelState.incomplete'), tone: 'bad' }
  if (!p.gatewayRunning) return { text: tr('bots.overview.badge.gatewayDown'), tone: 'dim' }
  const t = Object.hasOwn(STATE_KEYS, p.state) ? tr(STATE_KEYS[p.state]) : p.state ?? ''
  return { text: t || tr('bots.channelState.on'), tone: p.state === 'connected' ? 'ok' : p.errorMessage ? 'bad' : 'dim' }
}

function Platform({ p, profile, onChanged, cards = false }: { p: MessagingPlatform; profile: string; onChanged: () => void; cards?: boolean }) {
  const { t: tr } = useT()
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  // On the phone the credentials are read-only (env-key writes are Mac-only); the switch and the Test button stay.
  const readOnly = isMobile()
  const dirty = !readOnly && Object.keys(values).length > 0
  useReportUnsaved(`channel:${p.id}`, dirty)

  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true)
    setMsg(null)
    try {
      const text = await fn()
      if (text) setMsg({ ok: true, text })
      onChanged()
    } catch (e) {
      setMsg({ ok: false, text: adminErrorText(e) || tr('manage.failed') })
    } finally {
      setBusy(false)
    }
  }

  const st = stateText(p, tr)
  const Chev = open ? ChevronDown : ChevronRight
  const fields = p.envVars.filter((v) => !v.advanced || v.isSet)
  const advanced = p.envVars.filter((v) => v.advanced && !v.isSet)

  if (cards) {
    const tone = st.tone === 'ok' ? 'ok' : st.tone === 'bad' ? 'bad' : 'muted'
    return (
      <div>
        <div className="st-row bp-tool-row">
          <button type="button" className="bp-chev bp-chev-btn" aria-expanded={open} aria-label={tr('bots.channels.details', { name: p.name })} onClick={() => setOpen(!open)}>
            {open ? '▾' : '▸'}
          </button>
          <span className="st-row-text">
            <span className="bp-ov-title">
              <span className={p.enabled || p.configured ? 'st-row-label' : 'st-row-label bp-dim'}>{p.name}</span>
              <Chip tone={tone}>{st.text}</Chip>
            </span>
            {p.description && <span className="st-row-desc">{p.description}</span>}
          </span>
          <button type="button" className="st-link" onClick={() => setOpen(!open)}>
            {open ? tr('bots.progress.close') : tr('bots.wizard.summary.setUp')}
          </button>
          <Switch label={tr('bots.toolsets.enabled', { name: p.name })} checked={p.enabled} disabled={busy} onChange={() => run(() => window.nisso.adminUpdatePlatform(p.id, { enabled: !p.enabled }, profile))} />
        </div>
        {open && (
          <>
            {p.errorMessage && <Note tone="bad">{p.errorMessage}</Note>}
            {[...fields, ...advanced].map((v) => (
              <div key={v.key} className="st-row bp-stack bp-indent">
                <span className="bp-stack-top">
                  <span className="st-row-label">
                    {v.prompt}
                    {v.required && ' *'}
                  </span>
                  <Chip>{v.key}</Chip>
                </span>
                <span className="bp-field-line">
                  <input
                    className="bp-field bp-field-mono"
                    type={v.isPassword ? 'password' : 'text'}
                    autoComplete="off"
                    spellCheck={false}
                    readOnly={readOnly}
                    aria-label={v.prompt}
                    placeholder={v.isSet ? (v.isList ? '' : v.redacted || tr('bots.channels.set')) : v.description || ''}
                    value={values[v.key] ?? (v.isList ? v.value ?? '' : '')}
                    onChange={(e) => !readOnly && setValues((x) => ({ ...x, [v.key]: e.target.value }))}
                  />
                  {v.isSet && !readOnly && (
                    <Btn danger disabled={busy} onClick={() => run(async () => { await window.nisso.adminUpdatePlatform(p.id, { clearEnv: [v.key] }, profile); return tr('bots.channels.cleared', { key: v.key }) })}>
                      {tr('common.delete')}
                    </Btn>
                  )}
                </span>
                {v.help && <span className="st-row-desc">{v.help}</span>}
              </div>
            ))}
            <Stack
              note={msg ? msg.text : readOnly ? tr('bots.channels.macOnly') : undefined}
              noteTone={msg ? (msg.ok ? 'ok' : 'bad') : undefined}
              acts={
                <>
                  <Btn
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const r = await window.nisso.adminTestPlatform(p.id, profile)
                        if (!r.ok) throw new Error(r.message || tr('bots.channels.testFailed'))
                        return r.message || tr('bots.channels.testOk')
                      })
                    }
                  >
                    {tr('bots.wizard.channel.test')}
                  </Btn>
                  {p.docsUrl && (
                    <button type="button" className="st-link" onClick={() => void window.nisso.openExternal(p.docsUrl!)}>
                      {tr('bots.channels.docsArrow')}
                    </button>
                  )}
                  {!readOnly && (
                    <button
                      type="button"
                      className="bp-primary"
                      disabled={!dirty || busy}
                      onClick={() =>
                        run(async () => {
                          await window.nisso.adminUpdatePlatform(p.id, { env: values }, profile)
                          setValues({})
                          return tr('bots.channels.saved')
                        })
                      }
                    >
                      {tr('common.save')}
                    </button>
                  )}
                </>
              }
            />
          </>
        )}
      </div>
    )
  }

  return (
    <li className="mcp-item">
      <div className="mcp-row">
        <button type="button" className="bs-row-main" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Chev size={14} strokeWidth={1.6} aria-hidden />
          <span className="bs-row-text">
            <span className="bs-row-title">{p.name}</span>
            {p.description && <span className="muted-line bs-row-desc">{p.description}</span>}
          </span>
          <span className={`bs-state bs-state-${st.tone}`}>{st.text}</span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={p.enabled}
          aria-label={tr('bots.toolsets.enabled', { name: p.name })}
          disabled={busy}
          className="switch mcp-switch"
          onClick={() => run(() => window.nisso.adminUpdatePlatform(p.id, { enabled: !p.enabled }, profile))}
        >
          <span className="switch-knob" />
        </button>
      </div>
      {open && (
        <div className="bs-detail">
          {p.errorMessage && <p className="bs-msg bs-msg-bad">{p.errorMessage}</p>}
          {[...fields, ...advanced].map((v) => (
            <label key={v.key} className="bs-field">
              <span className="bs-field-label">
                {v.prompt}
                {v.required && <span className="bs-req"> *</span>}
                <code className="bs-key">{v.key}</code>
              </span>
              <span className="bs-inline">
                <input
                  className="bs-input"
                  type={v.isPassword ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={readOnly}
                  placeholder={v.isSet ? (v.isList ? '' : v.redacted || tr('bots.channels.set')) : v.description || ''}
                  value={values[v.key] ?? (v.isList ? v.value ?? '' : '')}
                  onChange={(e) => !readOnly && setValues((x) => ({ ...x, [v.key]: e.target.value }))}
                />
                {v.isSet && !readOnly && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={busy}
                    onClick={() => run(async () => {
                      await window.nisso.adminUpdatePlatform(p.id, { clearEnv: [v.key] }, profile)
                      return tr('bots.channels.cleared', { key: v.key })
                    })}
                  >
                    {tr('common.delete')}
                  </button>
                )}
              </span>
              {v.help && <span className="muted-line bs-help">{v.help}</span>}
            </label>
          ))}
          {msg && (
            <p className={msg.ok ? 'bs-msg' : 'bs-msg bs-msg-bad'} role={msg.ok ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
          {readOnly && <p className="muted-line" title={tr('bots.channels.macOnly')}>{tr('bots.channels.macOnly')}</p>}
          <div className="bs-actions">
            {!readOnly && (
            <button
              type="button"
              className="btn"
              disabled={!dirty || busy}
              onClick={() =>
                run(async () => {
                  await window.nisso.adminUpdatePlatform(p.id, { env: values }, profile)
                  setValues({})
                  return tr('bots.channels.saved')
                })
              }
            >
              {tr('common.save')}
            </button>
            )}
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await window.nisso.adminTestPlatform(p.id, profile)
                  if (!r.ok) throw new Error(r.message || tr('bots.channels.testFailed'))
                  return r.message || tr('bots.channels.testOk')
                })
              }
            >
              {tr('bots.wizard.channel.test')}
            </button>
            {p.docsUrl && (
              <button type="button" className="btn-ghost" onClick={() => void window.nisso.openExternal(p.docsUrl!)}>
                <ExternalLink size={13} aria-hidden /> {tr('bots.channels.docs')}
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  )
}

/** Messaging: the bot's messaging channels (Telegram, Discord, Slack, …): on/off, credentials, test. */
export function ChannelsTab({ cards = false }: { cards?: boolean } = {}) {
  const { t: tr } = useT()
  const { profile } = useManagedProfile()
  const [rows, setRows] = useState<MessagingPlatform[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const gen = useRef(0)

  const load = (reset = false) => {
    const g = ++gen.current
    if (reset) setLoaded(false)
    window.nisso
      .adminMessagingPlatforms(profile)
      .then((r) => g === gen.current && (setRows(r ?? []), setFailed(r === null), setLoaded(true)))
      .catch(() => g === gen.current && (setFailed(true), setLoaded(true)))
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => load(true), [profile])

  const active = rows.filter((p) => p.enabled || p.configured)
  const shown = showAll ? rows : active
  if (cards) {
    return failed ? (
      <Note>{tr('common.unavailable')}</Note>
    ) : !loaded ? null : (
      <section className="st-group" aria-label={tr('bots.channels.title')}>
        <div className="st-group-head">
          <span className="st-group-text">
            <b>{tr('bots.channels.title')}</b>
            {shown.length === 0 && <span>{tr('bots.overview.noChannel')}</span>}
          </span>
        </div>
        <div className="st-card">
          {shown.map((p) => (
            <Platform key={p.id} p={p} profile={profile} onChanged={() => load()} cards />
          ))}
          {rows.length > active.length && (
            <button type="button" className="st-row st-row-btn bp-add-row" onClick={() => setShowAll(!showAll)}>
              <span className="bp-add-plus">+</span>
              <span>{showAll ? tr('bots.channels.onlyConnected') : tr('bots.channels.add', { count: rows.length - active.length })}</span>
            </button>
          )}
        </div>
      </section>
    )
  }
  return (
    <div className="mcp">
      <header className="mcp-head">
        <h2 className="skill-title">{tr('bots.section.messaging')}</h2>
        <p className="muted-line">{tr('bots.channels.intro')}</p>
      </header>
      {failed ? (
        <p className="muted-line">{tr('common.unavailable')}</p>
      ) : !loaded ? null : (
        <>
          {shown.length === 0 && <p className="muted-line">{tr('bots.overview.noChannel')}</p>}
          <ul className="mcp-list">
            {shown.map((p) => (
              <Platform key={p.id} p={p} profile={profile} onChanged={() => load()} />
            ))}
          </ul>
          {rows.length > active.length && (
            <button type="button" className="btn-ghost bs-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? tr('bots.channels.onlyConnected') : tr('bots.channels.add', { count: rows.length - active.length })}
            </button>
          )}
        </>
      )}
    </div>
  )
}
