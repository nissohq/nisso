import { useCallback, useEffect, useState } from 'react'
import { peerHostLabel, type AddVpsInput, type HandsStatus, type HomebaseInfo } from '../../shared/homebase'
import { MOVE_STEP_KEYS, MOVE_STEPS, type MoveProgress, type MoveStep, type StepState } from '../../shared/move'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { Btn, Group, Note, Row, Switch } from './ui'
import { addedAnyway, EMPTY_VPS_FORM, useVpsProbe, VpsFields, vpsFormReady, vpsInput } from '../homebase/VpsFields'
import { MemoryHomeGroup } from '../homebase/MemoryHome'
import { VpsClaudeGroup } from '../homebase/VpsClaude'
import { VpsAccess } from '../homebase/VpsAccess'
import { OwnVpsApart } from '../homebase/OwnVps'
import { useHomeView } from '../machines/store'
import { KeepDialog, needsKeep, SharedHomeGroups } from '../homebase/GatewayPlaces'

const STATE_KEYS: Record<StepState, string> = {
  pending: 'homebase.stepState.pending',
  running: 'homebase.stepState.running',
  done: 'homebase.stepState.done',
  failed: 'homebase.stepState.failed',
  rolledBack: 'homebase.stepState.rolledBack'
}
const toneOf = (s: StepState): 'ok' | 'warn' | 'dim' => (s === 'done' ? 'ok' : s === 'failed' || s === 'rolledBack' ? 'warn' : 'dim')

/** The seven labels: `switch` and `rest` are one row ("Switching"), the worse of the two states. */
const ROWS: MoveStep[] = MOVE_STEPS.filter((s) => s !== 'rest')
const RANK: Record<StepState, number> = { pending: 0, done: 1, running: 2, rolledBack: 3, failed: 4 }
function rowState(p: MoveProgress, s: MoveStep): StepState {
  if (s !== 'switch') return p.steps[s]
  const a = p.steps.switch
  const b = p.steps.rest
  if (a === 'done' && b === 'pending') return 'running'
  return RANK[b] > RANK[a] ? b : a
}

type Confirm = { title: string; body?: string; confirm: string; danger?: boolean; run: () => Promise<unknown> }

/**
 * Settings › Home: where the engine and the app's brain run, the Mac's hands. Mac-only. Spec 2026-12-12: a VPS
 * is added in shared mode (both machines run, the bots are the same on both); the old "move the home" is gone
 * (ruling 5). An old one-home state still shows its conflict, corrupt-file and resting-home repairs.
 */
export function HomebaseSection() {
  const { t, i18n } = useT()
  const [info, setInfo] = useState<HomebaseInfo | null>(null)
  const [hands, setHands] = useState<HandsStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [progress, setProgress] = useState<MoveProgress | null>(null)
  const [result, setResult] = useState<'moved' | 'rolledBack' | null>(null)
  const [form, setForm] = useState<AddVpsInput | null>(null)
  const [needRemoteLogin, setNeedRemoteLogin] = useState(false)
  const [askKeep, setAskKeep] = useState(false)
  const probe = useVpsProbe(form ?? EMPTY_VPS_FORM)
  const home = useHomeView()

  const handsWanted = (i: HomebaseInfo | null) =>
    !!i && i.mode === 'builtin' && i.self?.kind === 'mac' && (i.home?.kind === 'vps' || (i.homeMode === 'shared' && !i.separate && i.peers.some((p) => p.kind === 'vps')))

  const load = useCallback(async () => {
    const i = await window.nisso.homebaseInfo()
    setInfo(i)
    if (i.moving) setProgress(i.moving)
    if (handsWanted(i)) setHands(await window.nisso.homebaseHandsStatus())
  }, [])

  useEffect(() => {
    let live = true
    load().catch((e) => live && setError(errorText(e)))
    const off = window.nisso.onHomebaseMoveProgress?.((p) => live && setProgress(p))
    return () => {
      live = false
      off?.()
    }
  }, [load])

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

  if (!info) return error ? <Note tone="bad" role="alert">{error}</Note> : null

  const builtin = info.mode === 'builtin'
  const homeLabel = (): string => {
    if (!info.home || (info.self && info.home.id === info.self.id)) return t('homebase.home.mac')
    return info.home.kind === 'vps' ? t('homebase.home.vps', { name: info.home.name }) : info.home.name
  }
  const hasVps = info.peers.some((p) => p.kind === 'vps')
  const shared = info.homeMode === 'shared'

  const toggleHands = () => {
    if (!hands) return
    if (hands.enabled) return askRevoke()
    if (!hands.remoteLogin) {
      setNeedRemoteLogin(true)
      return
    }
    setNeedRemoteLogin(false)
    act(() => window.nisso.homebaseHandsEnable(hands.bots))
  }
  const askRevoke = () =>
    setConfirm({ title: t('homebase.hands.revoke'), body: t('homebase.hands.revokeConfirm'), confirm: t('homebase.hands.revoke'), danger: true, run: () => window.nisso.homebaseHandsRevoke() })

  const submitForm = (keep?: 'mac' | 'vps') => {
    if (!form) return
    const input = { ...vpsInput(form), ...probe.confirmed, ...(keep ? { keep } : {}) }
    act(async () => {
      // Spec https pairing §7.2: the check first; its result is shown and the next press installs.
      if (probe.needed) {
        return probe.run().catch((e) => {
          probe.failed(e)
          throw e
        })
      }
      try {
        await window.nisso.homebaseAddVps(input)
      } catch (e) {
        // §13.1: the VPS already holds bots; nothing was changed yet. Ask whose stay, then add again.
        if (addedAnyway(e)) {
          setForm(null)
          await load()
        }
        probe.failed(e)
        if (!needsKeep(e)) throw e
        setAskKeep(true)
        return
      }
      // The auth key leaves the renderer's state as soon as the install is done.
      // Nothing moves until the owner picks the VPS in the switcher (owner decision 2026-12-12).
      setForm(null)
      if (input.fresh) home.openNew()
    })
  }

  return (
    <>
      <Group title={t('homebase.group.where')}>
        <Row label={info.separate ? t('homebase.own.both') : shared ? t('homebase.shared.both') : homeLabel()} meta={shared ? undefined : info.home ? peerHostLabel(info.home) : undefined} metaTone="dim" />
        {!builtin && <Note>{t('homebase.externalReadOnly')}</Note>}
        {builtin && !shared && info.role === 'guest' && <Note>{t('homebase.home.guestNote')}</Note>}
        {builtin && !hasVps && (
          <Row label={t('homebase.addVps')} desc={t('homebase.addVpsDesc')}>
            <Btn disabled={busy} onClick={() => setForm({ ...EMPTY_VPS_FORM })}>
              {t('homebase.addVps')}
            </Btn>
          </Row>
        )}
      </Group>

      {builtin && shared && hasVps && !info.separate && <SharedHomeGroups />}
      {builtin && shared && hasVps && info.separate && <OwnVpsApart />}
      {builtin && shared && hasVps && !info.separate && info.self?.kind === 'mac' && <MemoryHomeGroup />}
      {builtin && shared && hasVps && info.self?.kind === 'mac' && <VpsClaudeGroup />}
      {builtin && shared && hasVps && info.self?.kind === 'mac' && <VpsAccess onChanged={() => void load().catch(() => undefined)} />}

      {builtin && info.corrupt && (
        <Group title={t('homebase.corrupt.title')}>
          <Note tone="bad" role="alert">
            {t('homebase.corrupt.body')}
          </Note>
          <Row label={t('homebase.corrupt.reset')}>
            <Btn
              disabled={busy}
              onClick={() =>
                setConfirm({ title: t('homebase.corrupt.title'), body: t('homebase.corrupt.confirm'), confirm: t('homebase.corrupt.reset'), run: () => window.nisso.homebaseResetCorrupt(true) })
              }
            >
              {t('homebase.corrupt.reset')}
            </Btn>
          </Row>
        </Group>
      )}

      {builtin && info.role === 'conflict' && !info.corrupt && (
        <Group title={t('homebase.conflict.title')}>
          {info.peers.map((p) => (
            <Row key={p.id} label={p.name} meta={peerHostLabel(p)} metaTone="dim">
              <Btn
                disabled={busy}
                onClick={() => setConfirm({ title: t('homebase.conflict.title'), body: p.name, confirm: t('homebase.conflictPick'), run: () => window.nisso.homebaseResolveConflict(p.id) })}
              >
                {t('homebase.conflictPick')}
              </Btn>
            </Row>
          ))}
        </Group>
      )}

      {progress && (
        <Group title={t('homebase.group.moving')}>
          {ROWS.map((s) => {
            const st = rowState(progress, s)
            return <Row key={s} label={t(MOVE_STEP_KEYS[s])} meta={t(STATE_KEYS[st])} metaTone={toneOf(st)} />
          })}
          {progress.error && (
            <Note tone="bad" role="alert">
              {t(`errors.${progress.error}`, progress.errorParams)}
            </Note>
          )}
        </Group>
      )}
      {result === 'moved' && <Note>{t('homebase.moved.push')}</Note>}
      {result === 'rolledBack' && <Note tone="bad">{t('homebase.rolledBack')}</Note>}

      {builtin && info.resting && (
        <Group title={t('homebase.resting.title')}>
          <Row label={t('homebase.resting.title')} desc={t('homebase.restingDesc')}>
            <Btn
              danger
              disabled={busy}
              onClick={() => setConfirm({ title: t('homebase.resting.title'), body: t('homebase.restingConfirm'), confirm: t('homebase.restingDelete'), danger: true, run: () => window.nisso.homebaseDeleteResting() })}
            >
              {t('homebase.restingDelete')}
            </Btn>
          </Row>
        </Group>
      )}

      {handsWanted(info) && hands && (
        <Group title={t('homebase.hands.title')} desc={t('homebase.hands.desc')}>
          <Row label={t('homebase.hands.toggle')}>
            <Switch checked={hands.enabled} onChange={toggleHands} label={t('homebase.hands.toggle')} disabled={busy} />
          </Row>
          {needRemoteLogin && !hands.remoteLogin && (
            <Row label={t('homebase.hands.remoteLoginOff')}>
              <Btn onClick={() => void window.nisso.homebaseOpenRemoteLogin().catch((e) => setError(errorText(e)))}>{t('homebase.hands.openSettings')}</Btn>
            </Row>
          )}
          <Row label={t('homebase.hands.revoke')}>
            <Btn danger disabled={busy} onClick={askRevoke}>
              {t('homebase.hands.revoke')}
            </Btn>
          </Row>
        </Group>
      )}

      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}

      {form && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && setForm(null)}>
          <form
            className="st-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('homebase.addVps')}
            onSubmit={(e) => {
              e.preventDefault()
              submitForm()
            }}
          >
            <b className="st-dialog-title">{t('homebase.addVps')}</b>
            <VpsFields form={form} onChange={setForm} probe={probe} />
            <div className="st-dialog-actions">
              <Btn disabled={busy} onClick={() => setForm(null)}>
                {t('common.cancel')}
              </Btn>
              {form.fresh !== undefined && (
                <Btn disabled={busy || !vpsFormReady(form)} onClick={() => submitForm()}>
                  {t(probe.label(busy))}
                </Btn>
              )}
            </div>
          </form>
        </div>
      )}

      {askKeep && (
        <KeepDialog
          onCancel={() => setAskKeep(false)}
          onPick={(keep) => {
            setAskKeep(false)
            submitForm(keep)
          }}
        />
      )}

      {confirm && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setConfirm(null)}>
          <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={confirm.title}>
            <b className="st-dialog-title">{confirm.title}</b>
            {confirm.body && <p className="st-dialog-body">{confirm.body}</p>}
            <div className="st-dialog-actions">
              <Btn onClick={() => setConfirm(null)}>{t('common.cancel')}</Btn>
              <Btn
                danger={confirm.danger}
                disabled={busy}
                onClick={() => {
                  const c = confirm
                  setConfirm(null)
                  act(c.run)
                }}
              >
                {confirm.confirm}
              </Btn>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
