import { useCallback, useEffect, useState } from 'react'
import type { AddVpsInput, MemoryHomeStatus } from '../../shared/homebase'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row } from '../settings/ui'
import { errorText } from '../ui/errorText'

type Place = 'mac' | 'vps'
const PLACE: Record<Place, string> = { mac: 'homebase.memory.mac', vps: 'homebase.memory.vps' }
const STEP: Record<string, string> = {
  check: 'homebase.memory.step.check',
  copy: 'homebase.memory.step.copy',
  send: 'homebase.memory.step.send',
  restore: 'homebase.memory.step.restore',
  follow: 'homebase.memory.step.follow',
  hold: 'homebase.memory.step.hold',
  level: 'homebase.memory.step.level',
  turn: 'homebase.memory.step.turn'
}
/** A little behind is normal while the bots talk. */
const LEVEL_BYTES = 4 * 1024 * 1024

/** This Mac uses Hindsight: only then is there a choice of where the memory lives. */
export function useHindsight(): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve(window.nisso.engineInfo?.()).then((i) => live && setOn(i?.memoryBackend === 'hindsight'), () => undefined)
    return () => {
      live = false
    }
  }, [])
  return on
}

/** Adding a machine: where the memory will live. */
export function MemoryHomeChoice({ form, onChange, disabled }: { form: AddVpsInput; onChange: (f: AddVpsInput) => void; disabled?: boolean }) {
  const { t } = useT()
  if (!useHindsight()) return null
  return (
    <div className="st-dialog-body">
      <span>{t('homebase.memory.choose')}</span>
      <div className="st-seg" role="group" aria-label={t('homebase.memory.choose')} style={{ width: 'fit-content', margin: '6px 0' }}>
        {(['mac', 'vps'] as const).map((p) => (
          <button key={p} type="button" className="st-seg-opt" aria-pressed={(form.memoryHome ?? 'mac') === p} disabled={disabled} onClick={() => onChange({ ...form, memoryHome: p })}>
            {t(PLACE[p])}
          </button>
        ))}
      </div>
      <p>{t('homebase.memory.chooseHint')}</p>
    </div>
  )
}

/** Settings › Home: the memory on the two machines, and the switch of its home. */
export function MemoryHomeGroup() {
  const { t } = useT()
  const [st, setSt] = useState<MemoryHomeStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ask, setAsk] = useState<Place | null>(null)

  const load = useCallback(async () => setSt((await window.nisso.homebaseMemory?.()) ?? null), [])
  useEffect(() => {
    let live = true
    load().catch(() => undefined)
    const off = window.nisso.onHomebaseMemory?.((s) => live && setSt(s))
    const timer = setInterval(() => void load().catch(() => undefined), 10_000)
    return () => {
      live = false
      off?.()
      clearInterval(timer)
    }
  }, [load])
  if (!st) return null

  const act = (fn: () => Promise<unknown>): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(fn)
      .catch((e) => setError(errorText(e)))
      .finally(() => {
        setBusy(false)
        void load().catch(() => undefined)
      })
  }
  const working = busy || st.step !== null
  // Without the other machine the memory can only be taken over by this Mac, and only from a home that is away.
  // Also when that machine is there again, but installed anew and empty.
  const gone = st.error?.code === 'memhome.homeGone'
  const without = ask === 'mac' && (!st.connected || gone)
  const note = st.step ? t(STEP[st.step] ?? STEP.check) : !st.home ? t('homebase.memory.none') : !st.connected ? t('homebase.memory.apart') : st.behindBytes > LEVEL_BYTES ? t('homebase.memory.behind') : t('homebase.memory.synced')

  return (
    <Group title={t('homebase.memory.title')} desc={t('homebase.memory.desc')}>
      {st.home && (
        <Row label={t('homebase.memory.where')}>
          <div className="st-seg" role="group" aria-label={t('homebase.memory.where')}>
            {(['mac', 'vps'] as const).map((p) => (
              <button key={p} type="button" className="st-seg-opt" aria-pressed={st.home === p} disabled={working || (p === 'vps' && !st.connected)} onClick={() => st.home !== p && setAsk(p)}>
                {t(PLACE[p])}
              </button>
            ))}
          </div>
        </Row>
      )}
      <Note role="status">{note}</Note>
      {st.waiting > 0 && <Note>{t('homebase.memory.waiting', { count: st.waiting })}</Note>}
      {st.held && !st.connected && !working && (
        <Row label={t('homebase.memory.held')}>
          <Btn onClick={() => setAsk('mac')}>{t('homebase.memory.withoutGo')}</Btn>
        </Row>
      )}
      {(!st.home || (st.error && !gone)) && (
        <Row label={st.error ? t(`errors.${st.error.code}`, st.error.params) : t('homebase.memory.send')}>
          <Btn disabled={working} onClick={() => act(() => window.nisso.homebaseMemoryRetry())}>
            {t(st.home ? 'homebase.memory.retry' : 'homebase.memory.send')}
          </Btn>
        </Row>
      )}
      {gone && <Note tone="bad">{t('errors.memhome.homeGone')}</Note>}
      {error && !st.error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      {ask && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setAsk(null)}>
          <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={t(without ? 'homebase.memory.withoutTitle' : 'homebase.memory.moveTitle', { machine: t(PLACE[ask]) })}>
            <b className="st-dialog-title">{t(without ? 'homebase.memory.withoutTitle' : 'homebase.memory.moveTitle', { machine: t(PLACE[ask]) })}</b>
            <p className="st-dialog-body">{t(without ? 'homebase.memory.withoutBody' : 'homebase.memory.moveBody')}</p>
            <div className="st-dialog-actions">
              <Btn onClick={() => setAsk(null)}>{t('common.cancel')}</Btn>
              <Btn
                danger={without}
                onClick={() => {
                  const to = ask
                  setAsk(null)
                  act(() => window.nisso.homebaseMemoryMove(to, without))
                }}
              >
                {t(without ? 'homebase.memory.withoutGo' : 'homebase.memory.moveGo')}
              </Btn>
            </div>
          </div>
        </div>
      )}
    </Group>
  )
}
