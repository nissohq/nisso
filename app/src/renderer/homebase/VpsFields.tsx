import { useState } from 'react'
import type { AddVpsInput, VpsHostKey, VpsProbeResult } from '../../shared/homebase'
import { decodeError } from '../../shared/i18n/errors'
import { useT } from '../i18n/I18nProvider'
import { MemoryHomeChoice } from './MemoryHome'
import { useVpsSetup, VpsInstallStep } from './useVpsSetup'
import './vps-start.css'

/** Spec https pairing D37: the public way is the default; Tailscale is an advanced choice. */
export const EMPTY_VPS_FORM: AddVpsInput = { host: '', user: 'root', keyFile: '', name: '', transport: 'https' }

const isTailnet = (f: AddVpsInput): boolean => f.transport === 'tailnet'

/** What "Add a VPS" needs before it may start (the same rule in Settings › Home and the machine switcher). */
export const vpsFormReady = (f: AddVpsInput): boolean => f.fresh !== undefined && !!f.host && !!f.keyFile && !!f.name && (!isTailnet(f) || !!f.tailscaleAuthKey)

/** What goes over IPC: only the fields of the chosen transport. */
export const vpsInput = (f: AddVpsInput): AddVpsInput => {
  const { tailscaleAuthKey, domain, memoryHome, fresh, ...others } = f
  const rest = { ...others, ...(fresh ? { fresh } : memoryHome ? { memoryHome } : {}) }
  return isTailnet(f) ? { ...rest, tailscaleAuthKey } : { ...rest, ...(domain?.trim() ? { domain: domain.trim() } : {}) }
}

const targetKey = (f: AddVpsInput): string => JSON.stringify([f.transport, f.host, f.user, f.keyFile, f.domain ?? ''])

/**
 * Before an install (spec https pairing §7.2, §7.8): the server's SSH host key is compared by the owner, unless this Mac
 * already knows it; then, for https, the server is looked at (read-only) and the result is shown. The next press
 * installs. A changed address starts over.
 */
export function useVpsProbe(form: AddVpsInput) {
  const [state, setState] = useState<{ key: string; hostKey: VpsHostKey; confirmed: boolean; result: VpsProbeResult | null } | null>(null)
  const now = state && state.key === targetKey(form) ? state : null
  const asking = now && !now.confirmed ? now.hostKey : null
  return {
    result: now?.result ?? null,
    /** The host key the owner has to compare now, or null. */
    asking,
    needed: !now?.confirmed || (!isTailnet(form) && !now.result),
    /** What goes with the install: the confirmed fingerprint. */
    confirmed: now?.confirmed ? { hostKey: now.hostKey.fingerprint } : {},
    label(busy: boolean): string {
      if (asking) return asking.state === 'changed' ? 'homebase.hostKey.matchesAgain' : 'homebase.hostKey.matches'
      if (!now?.confirmed || (!isTailnet(form) && !now.result)) return busy ? 'homebase.form.checking' : 'homebase.form.check'
      return busy ? 'homebase.form.installing' : 'homebase.form.submit'
    },
    /** Another host key came up after the confirm: the next press reads and shows it again. */
    failed(e: unknown): void {
      if (['homebase.hostKeyChanged', 'homebase.hostKeyConfirm'].includes(decodeError(e)?.code ?? '')) setState(null)
    },
    /** One press: shows the host key, or takes the press as "it matches" and checks the server. */
    async run(): Promise<void> {
      const key = targetKey(form)
      const { host, user, keyFile, domain } = vpsInput(form)
      const hostKey = now?.hostKey ?? (await window.nisso.homebaseVpsHostKey(host))
      const confirmed = !!now || hostKey.state === 'known'
      setState({ key, hostKey, confirmed, result: null })
      if (!confirmed || isTailnet(form)) return
      const result = await window.nisso.homebaseProbeVps({ host, user, keyFile, hostKey: hostKey.fingerprint, ...(domain ? { domain } : {}) })
      setState({ key, hostKey, confirmed, result })
    }
  }
}

const FIELDS = [
  ['host', 'homebase.form.host', 'text'],
  ['user', 'homebase.form.user', 'text'],
  ['keyFile', 'homebase.form.keyFile', 'text'],
  ['name', 'homebase.form.name', 'text']
] as const

/** The add-VPS fields; the caller owns the state and the submit. */
export function VpsFields({ form, onChange, disabled = false, probe }: { form: AddVpsInput; onChange: (f: AddVpsInput) => void; disabled?: boolean; probe?: Pick<ReturnType<typeof useVpsProbe>, 'asking' | 'result'> }) {
  const { t } = useT()
  const setup = useVpsSetup()
  const tailnet = isTailnet(form)
  const field = (k: 'host' | 'user' | 'keyFile' | 'name' | 'domain' | 'tailscaleAuthKey', key: string, type: string) => (
    <label key={k} className="st-dialog-body">
      <span>{t(key)}</span>
      <input className="st-field" type={type} autoComplete="off" spellCheck={false} disabled={disabled} aria-label={t(key)} value={form[k] ?? ''} onChange={(e) => onChange({ ...form, [k]: e.target.value })} />
    </label>
  )
  // The question first: it decides what happens to the bots, the rest is only an address.
  if (form.fresh === undefined) return <StartQuestion onPick={(fresh) => onChange({ ...form, fresh })} />
  return (
    <>
      <div className="vps-start-picked">
        <span>
          <b>{t(form.fresh ? 'homebase.start.fresh' : 'homebase.start.same')}</b>
        </span>
        <button type="button" className="btn-ghost" disabled={disabled} onClick={() => onChange({ ...form, fresh: undefined })}>
          {t('homebase.start.change')}
        </button>
      </div>
      {FIELDS.map(([k, key, type]) => field(k, key, type))}
      {!form.fresh && <MemoryHomeChoice form={form} onChange={onChange} disabled={disabled} />}
      <details className="st-dialog-body" open={tailnet || undefined}>
        <summary>{t('homebase.form.advanced')}</summary>
        {!tailnet && field('domain', 'homebase.form.domain', 'text')}
        {!tailnet && <p>{t('homebase.form.domainHint')}</p>}
        <label>
          <input type="checkbox" disabled={disabled} checked={tailnet} onChange={(e) => onChange({ ...form, transport: e.target.checked ? 'tailnet' : 'https', tailscaleAuthKey: undefined })} /> {t('homebase.form.useTailscale')}
        </label>
        {tailnet && field('tailscaleAuthKey', 'homebase.form.authKey', 'password')}
        {tailnet && <p>{t('homebase.form.authKeyHint')}</p>}
      </details>
      {probe?.asking && <HostKeyNote hostKey={probe.asking} />}
      {probe?.result && <VpsProbeNotes probe={probe.result} />}
      <VpsInstallStep step={setup?.installing} />
    </>
  )
}

/** What the VPS starts with: this Mac's bots, or nothing. */
function StartQuestion({ onPick }: { onPick: (fresh: boolean) => void }) {
  const { t } = useT()
  return (
    <div className="vps-start" role="group" aria-label={t('homebase.start.question')}>
      <b>{t('homebase.start.question')}</b>
      {([false, true] as const).map((fresh) => (
        <button key={String(fresh)} type="button" className="vps-start-opt" onClick={() => onPick(fresh)}>
          <b>{t(fresh ? 'homebase.start.fresh' : 'homebase.start.same')}</b>
          <span>{t(fresh ? 'homebase.start.freshDesc' : 'homebase.start.sameDesc')}</span>
        </button>
      ))}
    </div>
  )
}

/** §7.8: the fingerprint and how to compare it, in plain words. */
export function HostKeyNote({ hostKey }: { hostKey: VpsHostKey }) {
  const { t } = useT()
  const changed = hostKey.state === 'changed'
  return (
    <div className="st-dialog-body" role={changed ? 'alert' : 'status'}>
      <p>
        <b>{t(changed ? 'homebase.hostKey.changed' : 'homebase.hostKey.title')}</b>
      </p>
      <p>{t(changed ? 'homebase.hostKey.changedBody' : 'homebase.hostKey.body')}</p>
      <p>
        <code aria-label={t('homebase.hostKey.label')}>{hostKey.fingerprint}</code>
      </p>
      <p>{t('homebase.hostKey.how')}</p>
      <p>
        <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>
      </p>
      <p>{t('homebase.hostKey.mismatch')}</p>
    </div>
  )
}

const EDGE_NOTE_KEYS: Record<VpsProbeResult['note'], string> = {
  free443: 'homebase.edge.free443',
  taken443: 'homebase.edge.taken443',
  bothTaken: 'homebase.edge.bothTaken',
  forwarded: 'homebase.edge.forwarded'
}

/** The VPS is installed and paired, only its public address does not answer yet: the add is done, the note stays. */
export const addedAnyway = (e: unknown): boolean => ['homebase.edge.noCertYet', 'homebase.edge.unreachable', 'memhome.addedWithout', 'memhome.addedHomeMac'].includes(decodeError(e)?.code ?? '')

/** What the check found, in plain words (§7.2, §7.4). */
export function VpsProbeNotes({ probe }: { probe: VpsProbeResult }) {
  const { t } = useT()
  return (
    <div className="st-dialog-body" role="status">
      <p>{t(EDGE_NOTE_KEYS[probe.note], { port: probe.port, host: probe.host })}</p>
      {probe.uses80 && <p>{t('homebase.edge.uses80')}</p>}
      {probe.nat && <p>{t('homebase.edge.nat', { port: probe.port })}</p>}
      {probe.passwordAuth && <p>{t('homebase.edge.passwordAuth')}</p>}
    </div>
  )
}
