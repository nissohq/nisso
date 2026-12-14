// BotCreate-15: "Delete Sage?" — what goes, what stays, export first, typed-name confirm. Main checks the name again.
import { useEffect, useState } from 'react'
import { adminErrorCode, adminErrorText } from '../../../shared/admin'
import type { DeleteBotPreview } from '../../../shared/bots'
import { useBotList } from '../../hooks/useBotNames'
import { useNav } from '../../shell/Nav'
import { LIFECYCLE_EVENT } from './PauseFlow'
import { showBotToast } from './toast'
import './bot-actions.css'
import { translateLive } from '../../../shared/i18n/errors'
import type { RelativeT } from '../../../shared/i18n/format'
import { useT } from '../../i18n/I18nProvider'
import { APP_NAMES } from '../../../shared/coexist'

export interface DeleteBotDialogProps {
  bot: { name: string; displayName: string }
  onClose(): void
  /** "Pause it instead" */
  onPause(): void
}

type Line = { t: string; d?: string }

export function goneLines(p: DeleteBotPreview | null, name: string, tr: RelativeT = translateLive): Line[] {
  const out: Line[] = [{ t: tr('bots.delete.gone.settings') }]
  out.push({ t: p?.sessions === null || !p ? tr('bots.delete.gone.sessionsUnknown') : p.sessions === 0 ? tr('bots.delete.gone.noSessions') : tr('bots.delete.gone.sessions', { count: p.sessions }) })
  out.push({ t: tr('bots.delete.gone.memory') })
  out.push({ t: p?.skills === null || !p ? tr('bots.delete.gone.skillsUnknown') : tr('bots.delete.gone.skills', { count: p.skills }) })
  if (p && p.cronJobs.length) out.push({ t: tr('bots.delete.gone.cronJobs', { count: p.cronJobs.length }), d: p.cronJobs.map((j) => j.name).join(', ') })
  for (const c of p?.channels ?? []) out.push({ t: tr('bots.delete.gone.channel', { label: c.label }), d: tr('bots.delete.gone.channelDesc') })
  if (p?.alias) out.push({ t: tr('bots.delete.gone.alias', { name }), d: `~/.local/bin/${name}` })
  return out
}

export function keptLines(p: DeleteBotPreview | null, tr: RelativeT = translateLive): Line[] {
  const tg = p?.channels.some((c) => c.platform === 'telegram')
  return [
    { t: tr('bots.delete.kept.docs'), d: tr('bots.delete.kept.docsDesc', { docsDir: `~/Documents/${APP_NAMES.documentsFolder}` }) },
    { t: tr('bots.delete.kept.kanban'), d: p?.kanbanTasks ? tr('bots.delete.kept.kanbanCount', { count: p.kanbanTasks }) : tr('bots.delete.kept.kanbanDesc') },
    ...(tg ? [{ t: tr('bots.delete.kept.telegram'), d: tr('bots.delete.kept.telegramDesc') }] : []),
    { t: tr('bots.delete.kept.others'), d: tr('bots.delete.kept.othersDesc') }
  ]
}

export function DeleteBotDialog({ bot, onClose, onPause }: DeleteBotDialogProps) {
  const { t } = useT()
  const nav = useNav()
  const list = useBotList()
  const [preview, setPreview] = useState<DeleteBotPreview | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [err, setErr] = useState('')
  const match = typed.trim() === bot.name

  useEffect(() => {
    let live = true
    window.nisso.botDeletePreview(bot.name).then(
      (p) => live && setPreview(p),
      () => undefined
    )
    return () => {
      live = false
    }
  }, [bot.name])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const doExport = async () => {
    setExporting(true)
    try {
      const r = await window.nisso.botExport(bot.name)
      if (r) showBotToast({ text: t('bots.actions.exported', { file: r.archive.split('/').pop() }), action: { label: t('bots.actions.reveal'), run: () => void window.nisso.revealInFinder(r.archive).catch(() => undefined) } })
    } catch (e) {
      setErr(adminErrorText(e) || t('bots.actions.exportFailed'))
    } finally {
      setExporting(false)
    }
  }
  const doDelete = async () => {
    if (!match || busy) return
    setBusy(true)
    setErr('')
    try {
      const r = await window.nisso.botDelete(bot.name, typed.trim())
      window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
      void list.refresh().catch(() => undefined)
      onClose()
      nav.navigate('bots')
      showBotToast({ text: r.settlementPending ? t('bots.delete.settling') : t('bots.delete.deleted', { name: bot.displayName }) })
    } catch (e) {
      // A refusal (typed name, default, dev guard) changed nothing. A server error may come after the engine already
      // stopped the bot and started removing it: say so, and re-read the lists.
      const code = adminErrorCode(e)
      const text = adminErrorText(e)
      if (code === 'confirm' || code === 'refused' || code === 'notfound') setErr(text || t('bots.delete.failed'))
      else {
        setErr(t('bots.delete.interrupted', { error: text }).trim())
        window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
        void list.refresh().catch(() => undefined)
      }
      setBusy(false)
    }
  }

  return (
    <div className="ba-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="ba-delete" role="alertdialog" aria-modal="true" aria-label={t('bots.delete.dialogLabel', { name: bot.displayName })}>
        <div className="ba-head">
          <b className="ba-title is-big">{t('bots.delete.title', { name: bot.displayName })}</b>
          <span className="ba-sub">{t('bots.delete.sub')}</span>
        </div>
        <div className="ba-cols">
          <div className="ba-col is-gone">
            <b>{t('bots.delete.goneHead')}</b>
            {goneLines(preview, bot.name, t).map((l) => (
              <span key={l.t} className="ba-line">
                <span>{l.t}</span>
                {l.d && <span className="ba-line-d">{l.d}</span>}
              </span>
            ))}
          </div>
          <div className="ba-col is-kept">
            <b>{t('bots.delete.keptHead')}</b>
            {keptLines(preview, t).map((l) => (
              <span key={l.t} className="ba-line">
                <span>{l.t}</span>
                {l.d && <span className="ba-line-d">{l.d}</span>}
              </span>
            ))}
          </div>
        </div>
        <div className="ba-export">
          <span>{t('bots.delete.exportHint')}</span>
          <button type="button" className="ba-btn is-sm" disabled={exporting || busy} onClick={() => void doExport()}>
            {t('bots.actions.export')}
          </button>
        </div>
        <label className="ba-confirm-field">
          <span>
            {t('bots.delete.typeToConfirm')} <b className="ba-mono">{bot.name}</b>
          </span>
          <input
            className="ba-input"
            aria-label={t('bots.delete.inputLabel')}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void doDelete()}
          />
        </label>
        {err && (
          <span role="alert" className="ba-err">
            {err}
          </span>
        )}
        <div className="ba-foot">
          <button type="button" className="ba-link" disabled={busy} onClick={onPause}>
            {t('bots.delete.pauseInstead')}
          </button>
          <span className="ba-flex" />
          <button type="button" className="ba-btn" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="ba-btn is-danger" disabled={!match || busy} onClick={() => void doDelete()}>
            {busy ? t('bots.delete.deleting') : t('bots.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
