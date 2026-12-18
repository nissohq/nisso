import { useCallback, useEffect, useState } from 'react'
import type { ConflictView, SyncStatus } from '../../shared/sync'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { decodeError } from '../../shared/i18n/errors'
import { Btn, Group, Note, Row } from '../settings/ui'

/** §13.1 reinstall (the VPS already holds bots) and the rebuild: whose bots stay. */
export function KeepDialog({ body, onPick, onCancel }: { body?: string; onPick: (keep: 'mac' | 'vps') => void; onCancel: () => void }) {
  const { t } = useT()
  return (
    <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={t('homebase.shared.keepTitle')}>
        <b className="st-dialog-title">{t('homebase.shared.keepTitle')}</b>
        <p className="st-dialog-body">{body ?? t('homebase.shared.keepBody')}</p>
        <div className="st-dialog-actions">
          <Btn onClick={onCancel}>{t('common.cancel')}</Btn>
          <Btn onClick={() => onPick('vps')}>{t('homebase.shared.keepVps')}</Btn>
          <Btn onClick={() => onPick('mac')}>{t('homebase.shared.keepMac')}</Btn>
        </div>
      </div>
    </div>
  )
}

/** The add failed only because the VPS already holds bots: ask whose stay, then add again with that answer. */
export const needsKeep = (e: unknown): boolean => decodeError(e)?.code === 'homebase.vpsHasBots'

/**
 * Picking the Mac while the VPS, which runs the bots and scheduled jobs, does not answer (ruling 2: never automatic,
 * only after the owner confirms).
 */
export function SwitchBackDialog({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  const { t } = useT()
  return (
    <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={t('homebase.shared.backTitle')}>
        <b className="st-dialog-title">{t('homebase.shared.backTitle')}</b>
        <p className="st-dialog-body">{t('homebase.shared.backBody')}</p>
        <div className="st-dialog-actions">
          <Btn onClick={onCancel}>{t('common.cancel')}</Btn>
          <Btn danger onClick={onConfirm}>
            {t('homebase.shared.back')}
          </Btn>
        </div>
      </div>
    </div>
  )
}

/**
 * Settings › Home in shared mode: both machines run; a read-only line says where the bots and scheduled jobs run
 * (the machine picked in the switcher), the version check with "Update the VPS", and the repair.
 */
export function SharedHomeGroups() {
  const { t } = useT()
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [conflicts, setConflicts] = useState<ConflictView[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [keepAsk, setKeepAsk] = useState(false)

  const load = useCallback(async () => {
    const [s, c] = await Promise.all([window.nisso.syncStatus(), Promise.resolve(window.nisso.syncConflicts?.()).catch(() => [])])
    setStatus(s)
    setConflicts(c ?? [])
  }, [])

  useEffect(() => {
    let live = true
    load().catch((e) => live && setError(errorText(e)))
    // A switch finishes on the other machine's next pass: look again now and then while the page is open.
    const timer = setInterval(() => void load().catch(() => undefined), 10_000)
    return () => {
      live = false
      clearInterval(timer)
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

  if (!status) return error ? <Note tone="bad">{error}</Note> : null
  const here = status.here
  const active = status.active === 'mac' ? t('homebase.shared.mac') : status.active === 'vps' ? t('homebase.shared.vps') : null

  return (
    <>
      <Group title={t('homebase.shared.title')} desc={t('homebase.shared.desc')}>
        <Row
          label={here === 'mac' ? t('homebase.shared.vps') : t('homebase.shared.mac')}
          meta={status.reachable ? t('machines.status.running') : t('machines.status.down')}
          metaTone={status.reachable ? 'ok' : 'warn'}
        />
        <Note role="status">{active ? t('homebase.shared.runsOn', { machine: active }) : t('homebase.shared.runsOnUnknown')}</Note>
        <Note>{t(status.importing ? 'homebase.shared.syncImporting' : status.configSync ? 'homebase.shared.syncOn' : 'homebase.shared.syncWaiting')}</Note>
        {status.memorySync === 'on' && !status.importing && <Note>{t('homebase.shared.memoryOn')}</Note>}
        {status.memorySync === 'waiting' && !status.importing && <Note>{t('homebase.shared.memoryWaiting')}</Note>}
        {status.memorySync === 'differs' && <Note role="status">{t('homebase.shared.memoryDiffersNote')}</Note>}
        {status.skew && (
          <Row label={t('homebase.shared.skew')}>
            {here === 'mac' && (
              <Btn disabled={busy} onClick={() => act(() => window.nisso.homebaseUpdateVps())}>
                {t('homebase.shared.update')}
              </Btn>
            )}
          </Row>
        )}
      </Group>

      {conflicts.length > 0 && (
        <Group title={t('homebase.shared.conflictsTitle')} desc={t('homebase.shared.conflictsDesc')}>
          {conflicts.map((c) => (
            <Row
              key={c.id}
              bot={c.about ? undefined : c.profile}
              label={c.about === 'questionsSwitch' || c.about === 'kanbanSwitch' ? t('homebase.shared.conflictSetting') : c.about ? t('homebase.shared.conflictProject') : c.profile}
              desc={t('homebase.shared.conflictRow', { file: c.about === 'questionsSwitch' ? t('settings.general.botsAnswer') : c.about === 'kanbanSwitch' ? t('settings.general.kanban') : c.about === 'projectsSwitch' ? t('homebase.shared.conflictProjectsSwitch') : c.file || t('homebase.shared.conflictProjectGone'), kept: c.kept === 'vps' ? t('homebase.shared.vps') : t('homebase.shared.mac') })}
            >
              {c.restorable && (
                <Btn disabled={busy} onClick={() => act(() => window.nisso.syncSettleConflict(c.id, true))}>
                  {t('homebase.shared.restore')}
                </Btn>
              )}
              <Btn disabled={busy} onClick={() => act(() => window.nisso.syncSettleConflict(c.id, false))}>
                {t('homebase.shared.ok')}
              </Btn>
            </Row>
          ))}
        </Group>
      )}

      {here === 'mac' && (
        <Group title={t('homebase.shared.repairTitle')}>
          <Row label={t('homebase.shared.rebuild')} desc={t('homebase.shared.rebuildDesc')}>
            <Btn disabled={busy} onClick={() => setKeepAsk(true)}>
              {t('homebase.shared.rebuildGo')}
            </Btn>
          </Row>
        </Group>
      )}

      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}

      {keepAsk && (
        <KeepDialog
          body={t('homebase.shared.rebuildConfirm')}
          onCancel={() => setKeepAsk(false)}
          onPick={(keep) => {
            setKeepAsk(false)
            act(() => window.nisso.homebaseRebuildVps(true, keep))
          }}
        />
      )}
    </>
  )
}
