import { useHomeView } from '../machines/store'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { VpsAddressResult, VpsAuthLogEntry, VpsDevice, VpsEdgeInfo, VpsPairingCode, VpsRepairInput } from '../../shared/homebase'
import type { Lang } from '../../shared/i18n'
import { formatDate } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row } from '../settings/ui'
import { errorText } from '../ui/errorText'

const KIND_KEYS: Record<VpsDevice['kind'], string> = {
  mac: 'homebase.access.kind.mac',
  phone: 'homebase.access.kind.phone',
  view: 'homebase.access.kind.view'
}
const EVENT_KEYS: Record<string, string> = {
  pair: 'homebase.access.event.pair',
  'pair.fail': 'homebase.access.event.pairFail',
  session: 'homebase.access.event.session',
  'session.fail': 'homebase.access.event.sessionFail',
  revoke: 'homebase.access.event.revoke',
  ratelimit: 'homebase.access.event.ratelimit',
  'cert.renewed': 'homebase.access.event.certRenewed',
  'cert.failing': 'homebase.access.event.certFailing',
  'edge.down': 'homebase.access.event.edgeDown'
}
const POLL_MS = 3000

type Ask = { title: string; body: string; confirm: string; danger?: boolean; run: () => Promise<unknown> }

/**
 * Spec https pairing phases 3 and 4, in Settings › Home: who may reach the VPS (pair a phone, revoke, the log),
 * and the repairs of its public address. A VPS on Tailscale only gets "also reach it without Tailscale".
 */
export function VpsAccess({ onChanged }: { onChanged: () => void }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const { separate } = useHomeView()
  const [edge, setEdge] = useState<VpsEdgeInfo | null>(null)
  const [devices, setDevices] = useState<VpsDevice[] | null>(null)
  const [pairing, setPairing] = useState<VpsPairingCode | null>(null)
  const [copied, setCopied] = useState(false)
  const [fresh, setFresh] = useState<VpsDevice | null>(null)
  const [log, setLog] = useState<VpsAuthLogEntry[] | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [form, setForm] = useState<{ action: 'publish' | 'address'; host: string; domain: string } | null>(null)
  const [moved, setMoved] = useState<VpsAddressResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const known = useRef<VpsDevice[]>([])
  known.current = devices ?? []

  const load = useCallback(async () => {
    const e = await window.nisso.homebaseVpsEdge()
    setEdge(e)
    if (e?.transport === 'https') setDevices(await window.nisso.homebaseVpsDevices())
  }, [])
  useEffect(() => {
    let live = true
    load().catch((e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [load])

  // §6.3 step 4: the moment a device uses the code, the owner sees it here, with Revoke.
  useEffect(() => {
    if (!pairing) return
    let live = true
    const before = new Set(known.current.map((d) => d.id))
    const timer = setInterval(() => {
      if (Date.now() > pairing.expiresAt) return setPairing(null)
      Promise.resolve()
        .then(() => window.nisso.homebaseVpsDevices())
        .then((list) => {
          const added = list.find((d) => !before.has(d.id))
          if (!live || !added) return
          setDevices(list)
          setFresh(added)
          setPairing(null)
        })
        .catch(() => undefined)
    }, POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [pairing])

  const act = (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(fn)
      .then(() => load())
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  const repair = (o: VpsRepairInput) =>
    act(async () => {
      setMoved(null)
      setPairing(null)
      const r = await window.nisso.homebaseVpsRepair(o)
      setForm(null)
      setMoved(r)
      onChanged()
    })

  if (!edge) return error ? <Note tone="bad" role="alert">{error}</Note> : null
  const https = edge.transport === 'https'

  const revoke = (d: VpsDevice) =>
    setAsk({
      title: t('homebase.access.revokeTitle', { name: d.name }),
      body: t('homebase.access.revokeBody'),
      confirm: t('homebase.access.revoke'),
      danger: true,
      run: async () => {
        await window.nisso.homebaseVpsRevoke(d.id)
        setFresh(null)
        // D26: a removed Mac also held the sync key. A VPS of its own has none.
        if (d.kind === 'mac' && !separate)
          setAsk({
            title: t('homebase.access.rotateTitle'),
            body: t('homebase.access.rotateBody'),
            confirm: t('homebase.access.rotate'),
            run: async () => {
              await window.nisso.homebaseVpsRepair({ action: 'rotateKey' })
              onChanged()
            }
          })
      }
    })

  const seen = (d: VpsDevice): string =>
    [
      t(KIND_KEYS[d.kind]),
      d.self ? t('homebase.access.thisMac') : '',
      t('homebase.access.lastSeen', { date: formatDate(new Date(d.lastSeenAt), lang, 'shortMonth') }),
      d.lastSeenIp ?? '',
      d.pushEnabled ? t('manage.mobile.pushOn') : ''
    ]
      .filter(Boolean)
      .join(' · ')

  return (
    <>
      {https && (
        <Group title={t('homebase.access.title')} desc={t('homebase.access.desc')}>
          {edge.selfsigned ? (
            <Note>{t('homebase.access.noPhones')}</Note>
          ) : (
            <Row label={t('manage.mobile.pairTitle')} desc={t('homebase.access.pairDesc')}>
              <Btn disabled={busy} onClick={() => act(async () => {
                setFresh(null)
                setCopied(false)
                setPairing(await window.nisso.homebaseVpsPairCode())
              })}>
                {t('manage.mobile.pair')}
              </Btn>
            </Row>
          )}
          {pairing && (
            <div className="st-pair">
              {pairing.qrDataUrl && <img src={pairing.qrDataUrl} alt={t('manage.mobile.qrAlt')} width={160} height={160} />}
              <div>
                <p className="st-pair-code" aria-label={t('manage.mobile.codeLabel')}>
                  {pairing.code}
                </p>
                <p className="st-pair-link" aria-label={t('homebase.access.link')}>
                  {pairing.url}
                </p>
                <Btn onClick={() => void navigator.clipboard.writeText(pairing.url).then(() => setCopied(true), (e) => setError(errorText(e)))}>
                  <span role="status">{t(copied ? 'homebase.access.linkCopied' : 'homebase.access.copyLink')}</span>
                </Btn>
                <p className="st-note">{t('homebase.access.pairPower')}</p>
                <p className="st-note">{t('homebase.access.pairHint', { host: edge.host })}</p>
              </div>
            </div>
          )}
          {fresh && (
            <div role="status">
              <Row label={t('homebase.access.newDevice', { name: fresh.name, ip: fresh.lastSeenIp ?? '–' })}>
                <Btn danger disabled={busy} onClick={() => revoke(fresh)}>
                  {t('homebase.access.revoke')}
                </Btn>
              </Row>
            </div>
          )}
          {devices?.map((d) => (
            <Row key={d.id} label={d.name} desc={seen(d)}>
              {!d.self && (
                <Btn danger disabled={busy} onClick={() => revoke(d)}>
                  {t('homebase.access.revoke')}
                </Btn>
              )}
            </Row>
          ))}
          <Row label={t('homebase.access.log')}>
            <Btn onClick={() => void window.nisso.homebaseVpsAuthLog(200).then(setLog, (e) => setError(errorText(e)))}>{t('homebase.access.logOpen')}</Btn>
          </Row>
        </Group>
      )}

      <Group title={t('homebase.repair.title')} desc={https ? t('homebase.repair.address', { host: edge.host }) : undefined}>
        {!https && (
          <Row label={t('homebase.repair.publish')} desc={t('homebase.repair.publishDesc')}>
            <Btn disabled={busy} onClick={() => setForm({ action: 'publish', host: '', domain: '' })}>
              {t('homebase.repair.publishGo')}
            </Btn>
          </Row>
        )}
        {https && (
          <>
            <Row label={t('homebase.repair.connection')} desc={t('homebase.repair.connectionDesc')}>
              <Btn disabled={busy} onClick={() => repair({ action: 'connection' })}>
                {t('homebase.repair.go')}
              </Btn>
            </Row>
            <Row label={t('homebase.repair.edge')} desc={t('homebase.repair.edgeDesc')}>
              <Btn disabled={busy} onClick={() => repair({ action: 'rechoose' })}>
                {t('homebase.repair.edgeGo')}
              </Btn>
            </Row>
            <Row label={t('homebase.repair.moved')} desc={t('homebase.repair.movedDesc')}>
              <Btn disabled={busy} onClick={() => setForm({ action: 'address', host: '', domain: '' })}>
                {t('homebase.repair.movedGo')}
              </Btn>
            </Row>
          </>
        )}
        {edge.forward && (
          <>
            <Note>{t('homebase.repair.forwardDesc')}</Note>
            <pre className="st-notices" aria-label="nginx">
              {edge.forward.nginx}
            </pre>
            <pre className="st-notices" aria-label="Caddy">
              {edge.forward.caddy}
            </pre>
            <Row label={t('homebase.repair.forwardDone')}>
              <Btn disabled={busy} onClick={() => repair({ action: 'rechoose', forwarded80: true })}>
                {t('homebase.repair.forwardGo')}
              </Btn>
            </Row>
          </>
        )}
        {busy && <Note role="status">{t('homebase.repair.working')}</Note>}
        {moved && <Note role="status">{t(moved.changed ? (moved.phonesOk ? 'homebase.repair.newAddress' : 'homebase.repair.newAddressNoPhones') : 'homebase.repair.sameAddress', { url: moved.url })}</Note>}
        {error && !form && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
      </Group>

      {form && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && setForm(null)}>
          <form
            className="st-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t(form.action === 'publish' ? 'homebase.repair.publish' : 'homebase.repair.moved')}
            onSubmit={(e) => {
              e.preventDefault()
              if (form.action === 'address') return form.host.trim() ? repair({ action: 'address', host: form.host.trim() }) : undefined
              repair({ action: 'publish', ...(form.host.trim() ? { host: form.host.trim() } : {}), ...(form.domain.trim() ? { domain: form.domain.trim() } : {}) })
            }}
          >
            <b className="st-dialog-title">{t(form.action === 'publish' ? 'homebase.repair.publish' : 'homebase.repair.moved')}</b>
            <p className="st-dialog-body">{t(form.action === 'publish' ? 'homebase.repair.publishBody' : 'homebase.repair.movedBody')}</p>
            <label className="st-dialog-body">
              <span>{t(form.action === 'publish' ? 'homebase.repair.publicHost' : 'homebase.repair.newHost')}</span>
              <input className="st-field" disabled={busy} value={form.host} autoCapitalize="off" spellCheck={false} onChange={(e) => setForm({ ...form, host: e.target.value })} />
            </label>
            {form.action === 'publish' && (
              <label className="st-dialog-body">
                <span>{t('homebase.form.domain')}</span>
                <input className="st-field" disabled={busy} value={form.domain} autoCapitalize="off" spellCheck={false} onChange={(e) => setForm({ ...form, domain: e.target.value })} />
              </label>
            )}
            {error && (
              <Note tone="bad" role="alert">
                {error}
              </Note>
            )}
            <div className="st-dialog-actions">
              <Btn disabled={busy} onClick={() => setForm(null)}>
                {t('common.cancel')}
              </Btn>
              <button type="submit" className="st-btn" disabled={busy || (form.action === 'address' && !form.host.trim())}>
                {t(busy ? 'homebase.repair.working' : 'homebase.repair.start')}
              </button>
            </div>
          </form>
        </div>
      )}

      {ask && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setAsk(null)}>
          <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={ask.title}>
            <b className="st-dialog-title">{ask.title}</b>
            <p className="st-dialog-body">{ask.body}</p>
            <div className="st-dialog-actions">
              <Btn onClick={() => setAsk(null)}>{t('common.cancel')}</Btn>
              <Btn
                danger={ask.danger}
                disabled={busy}
                onClick={() => {
                  setAsk(null)
                  act(ask.run)
                }}
              >
                {ask.confirm}
              </Btn>
            </div>
          </div>
        </div>
      )}

      {log && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setLog(null)}>
          <div className="st-dialog st-dialog-wide" role="dialog" aria-modal="true" aria-label={t('homebase.access.log')}>
            <b className="st-dialog-title">{t('homebase.access.log')}</b>
            {log.length === 0 ? (
              <p className="st-dialog-body">{t('homebase.access.logEmpty')}</p>
            ) : (
              <pre className="st-notices">
                {log
                  .map((e) => [new Date(e.at).toLocaleString(lang), EVENT_KEYS[e.event] ? t(EVENT_KEYS[e.event]) : e.event, e.name, e.ip, e.count && e.count > 1 ? `×${e.count}` : ''].filter(Boolean).join('  '))
                  .join('\n')}
              </pre>
            )}
            <div className="st-dialog-actions">
              <Btn onClick={() => setLog(null)}>{t('common.close')}</Btn>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
