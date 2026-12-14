import { useEffect, useState } from 'react'
import type { EngineInfo, EngineStatus, MemoryBackend } from '../../shared/engine'
import { MemoryInstall, toMb } from '../onboarding/MemoryInstall'
import { useT } from '../i18n/I18nProvider'
import { useImport } from '../importer/importStore'
import { isMobile } from '../mobile/platform'
import { errorText } from '../ui/errorText'
import { Btn, Group, Note, Row, Seg } from './ui'

/** Label key of each engine status. */
export const ENGINE_STATUS_KEYS: Record<EngineStatus, string> = {
  starting: 'engine.status.starting',
  running: 'engine.status.running',
  degraded: 'engine.status.degraded',
  stopped: 'engine.status.stopped',
  missing: 'engine.status.missing'
}

const toneOf = (s: EngineStatus): 'ok' | 'warn' | 'dim' => (s === 'running' ? 'ok' : s === 'degraded' || s === 'missing' ? 'warn' : 'dim')

/** Settings › Engine: the engine's state, versions, controls and memory.
 * Read-only on the phone. */
export function EngineSection() {
  const { t } = useT()
  const readOnly = isMobile()
  const isImporting = useImport().run?.status === 'running'
  const [info, setInfo] = useState<EngineInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  /** null: closed; '' after loading: the missing message. */
  const [notices, setNotices] = useState<string | null>(null)
  const [noticesLoading, setNoticesLoading] = useState(false)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.engineInfo())
      .then((i) => live && setInfo(i))
      .catch(() => live && setError(t('engine.loadFailed')))
    const off = window.nisso.onEngineInfo?.((i) => live && setInfo(i))
    return () => {
      live = false
      off?.()
    }
  }, [t])

  const act = (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(fn)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  const openNotices = () => {
    setNotices('')
    setNoticesLoading(true)
    Promise.resolve()
      .then(() => window.nisso.engineNotices())
      .then((text) => setNotices(typeof text === 'string' ? text : ''))
      .catch(() => setNotices(''))
      .finally(() => setNoticesLoading(false))
  }

  if (!info) return error ? <Note tone="bad" role="alert">{error}</Note> : null

  const builtin = info.mode === 'builtin'
  // Not installed, or installed but its folder is gone ('missing'): the download repairs it.
  const canInstall = builtin && info.corePack.pinned !== null && (!info.corePack.installed || info.status === 'missing')
  const installKinds = (): ('core' | 'memory')[] => (info.memoryPack.pinned && info.memoryBackend === 'hindsight' ? ['core', 'memory'] : ['core'])
  const detail = info.detail ? t(`errors.${info.detail}`, info.detailParams) : null
  const installError = info.install.error ? t(`errors.${info.install.error}`) : null

  return (
    <>
      <Group title={t('engine.group.state')}>
        {builtin && <Row label={t('engine.status.label')} desc={detail ?? undefined} meta={t(ENGINE_STATUS_KEYS[info.status])} metaTone={toneOf(info.status)} />}
        <Row label={t('engine.versions.engine')} meta={info.version && info.version.engine !== 'unknown' ? info.version.engine : t('engine.versions.unknown')} metaTone="dim" />
        <Row label={t('engine.versions.hindsight')} meta={info.version?.hindsight ?? t('engine.versions.unknown')} metaTone="dim" />
      </Group>

      {builtin && !readOnly && (
        <Group title={t('engine.group.actions')}>
          <Row label={t('engine.actions.restart')} desc={t('engine.actions.restartDesc')}>
            <Btn disabled={busy || info.status === 'missing'} onClick={() => act(() => (info.status === 'degraded' ? window.nisso.engineRetry() : window.nisso.engineRestart()))}>
              {t('engine.actions.restart')}
            </Btn>
          </Row>
          <Row label={t('engine.actions.openLogs')}>
            <Btn disabled={busy} onClick={() => act(() => window.nisso.engineOpenLogs())}>
              {t('engine.actions.openLogs')}
            </Btn>
          </Row>
          {canInstall && (
            <Row label={t('engine.actions.install')} desc={t('engine.actions.installDesc')}>
              <Btn disabled={busy || info.install.running} onClick={() => act(() => window.nisso.engineInstall(installKinds()))}>
                {info.install.running ? t('engine.actions.installing') : t('engine.actions.install')}
              </Btn>
            </Row>
          )}
          {installError && <Note tone="bad" role="alert">{installError}</Note>}
          {info.upgradeFailed && (
            <Row label={t('engine.upgrade.failed')} desc={isImporting ? t('importer.engineBusy') : undefined}>
              <Btn disabled={busy} onClick={() => act(() => window.nisso.engineUpgradeRetry())}>
                {t('engine.upgrade.retry')}
              </Btn>
            </Row>
          )}
        </Group>
      )}

      <MemoryGroup info={info} readOnly={readOnly} busy={busy} act={act} onDelete={() => setConfirmDelete(true)} />

      {!readOnly && (
        <Group title={t('engine.notices.title')}>
          <Row label={t('engine.notices.label')}>
            <Btn onClick={openNotices}>{t('engine.notices.button')}</Btn>
          </Row>
        </Group>
      )}

      {error && <Note tone="bad" role="alert">{error}</Note>}

      {notices !== null && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setNotices(null)}>
          <div className="st-dialog st-dialog-wide" role="dialog" aria-modal="true" aria-label={t('engine.notices.title')}>
            <b className="st-dialog-title">{t('engine.notices.title')}</b>
            {noticesLoading ? null : notices ? <pre className="st-notices">{notices}</pre> : <p className="st-dialog-body">{t('engine.notices.missing')}</p>}
            <div className="st-dialog-actions">
              <Btn onClick={() => setNotices(null)}>{t('common.close')}</Btn>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="st-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setConfirmDelete(false)}>
          <div className="st-dialog" role="alertdialog" aria-modal="true" aria-label={t('engine.memory.deleteConfirmTitle')}>
            <b className="st-dialog-title">{t('engine.memory.deleteConfirmTitle')}</b>
            <p className="st-dialog-body">{t('engine.memory.deleteConfirmBody')}</p>
            <div className="st-dialog-actions">
              <Btn onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</Btn>
              <Btn
                danger
                disabled={busy}
                onClick={() => {
                  setConfirmDelete(false)
                  act(() => window.nisso.engineDeleteHindsightData())
                }}
              >
                {t('engine.memory.deleteConfirm')}
              </Btn>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

const MEMORY_OPTIONS: MemoryBackend[] = ['nisso', 'hindsight', 'none']
const MEMORY_KEYS: Record<MemoryBackend, string> = { nisso: 'engine.memory.nisso', hindsight: 'engine.memory.hindsight', none: 'engine.memory.none' }

/** Settings › Engine › Memory: the built-in engine's memory backend, its status, the local embedder download and
 * the removal of old Hindsight data. */
function MemoryGroup({ info, readOnly, busy, act, onDelete }: { info: EngineInfo; readOnly: boolean; busy: boolean; act: (fn: () => Promise<void>) => void; onDelete: () => void }) {
  const { t } = useT()
  const b = info.memoryBackend
  const localMb = toMb(info.memoryLocalPack.size)
  const status =
    b === 'nisso'
      ? [
          info.embedder?.identity && info.embedder.identity !== 'none' ? t('engine.memory.embedderIdentity', { identity: info.embedder.identity }) : t('engine.memory.embedderNone'),
          info.embedder && info.embedder.pending > 0 ? t('engine.memory.pending', { count: info.embedder.pending }) : null
        ]
          .filter(Boolean)
          .join(' · ')
      : b === 'hindsight'
        ? t('engine.memory.hindsightVersion', { version: info.version?.hindsight ?? t('engine.versions.unknown') })
        : null
  return (
    <Group title={t('engine.memory.title')}>
      <Row label={t('engine.memory.label')} desc={t('engine.memory.desc')}>
        {readOnly ? (
          <span>{t(MEMORY_KEYS[b])}</span>
        ) : (
          <Seg
            label={t('engine.memory.label')}
            options={MEMORY_OPTIONS.map((m) => ({ value: m, label: t(MEMORY_KEYS[m]) }))}
            value={b}
            onChange={(m) => m !== b && !busy && act(() => window.nisso.engineSetMemory(m))}
          />
        )}
      </Row>
      {status && <Row label={t('engine.memory.statusLabel')} meta={status} metaTone="dim" />}
      {/* A switch to Hindsight downloads it first: its progress, Cancel and Retry (hidden once installed). */}
      {!readOnly && <MemoryInstall kind="memory" retryKinds={['memory']} />}
      {!readOnly && b === 'nisso' && info.localEmbedderOffered && !info.memoryLocalPack.installed && info.memoryLocalPack.pinned && (
        <>
          <Row label={t('engine.memory.localTitle')} desc={localMb !== null ? t('engine.memory.localDesc', { mb: localMb }) : t('engine.memory.localDescNoSize')}>
            <Btn disabled={busy || info.install.running} onClick={() => act(() => window.nisso.engineInstall(['memory-local']))}>
              {t('engine.memory.localButton')}
            </Btn>
          </Row>
          <MemoryInstall kind="memory-local" retryKinds={['memory-local']} />
        </>
      )}
      {!readOnly && b !== 'hindsight' && info.hindsightData && (
        <Row label={t('engine.memory.deleteTitle')} desc={t('engine.memory.deleteDesc')}>
          <Btn danger disabled={busy || info.install.running} onClick={onDelete}>
            {t('engine.memory.deleteButton')}
          </Btn>
        </Row>
      )}
    </Group>
  )
}
