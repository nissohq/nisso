// Pause / resume with the BotCreate-16 toast ("Sage paused. … Undo") and the live-session confirm.
import { useState, type ReactNode } from 'react'
import { adminErrorDetail, adminErrorText } from '../../../shared/admin'
import type { PauseOutcome } from '../../../shared/bots'
import { LIFECYCLE_EVENT } from '../../hooks/useBotNames'
import { dismissBotToast, showBotToast } from './toast'
import './bot-actions.css'
import { translateLive as tr } from '../../../shared/i18n/errors'
import { useT } from '../../i18n/I18nProvider'

export interface PauseTarget {
  name: string
  displayName: string
}

/** Other views (list, sidebar, bot page) re-read the lifecycle on this. */
export { LIFECYCLE_EVENT }
const changed = () => window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))

const failToast = (o: Extract<PauseOutcome, { ok: false }>, fallback: string) => showBotToast({ tone: 'bad', text: o.message || fallback, detail: o.detail })

/** One resume per bot at a time in this window (the main side serialises too). */
const resuming = new Set<string>()

export async function resumeBot(bot: PauseTarget, onChanged?: () => void): Promise<boolean> {
  if (resuming.has(bot.name)) return false
  resuming.add(bot.name)
  // The pause toast ("… Undo") is stale once a resume starts, whoever started it.
  dismissBotToast()
  let o: PauseOutcome
  try {
    o = await window.nisso.botResume(bot.name)
  } catch (e) {
    showBotToast({ tone: 'bad', text: adminErrorText(e) || tr('bots.pauseFlow.resumeFailed', { name: bot.displayName }), detail: adminErrorDetail(e) })
    return false
  } finally {
    resuming.delete(bot.name)
  }
  changed()
  onChanged?.()
  if (!o.ok) {
    failToast(o, tr('bots.pauseFlow.resumeFailed', { name: bot.displayName }))
    return false
  }
  showBotToast(o.warn ? { tone: 'bad', text: tr('bots.pauseFlow.resumedWarn', { name: bot.displayName, warn: o.warn }) } : { text: tr('bots.pauseFlow.resumed', { name: bot.displayName }) })
  return true
}

/** `pause(bot)`; when the bot is mid-answer the returned `dialog` asks first. */
export function usePauseFlow(onChanged?: () => void): { pause(bot: PauseTarget): Promise<void>; resume(bot: PauseTarget): Promise<boolean>; dialog: ReactNode } {
  const { t } = useT()
  const [live, setLive] = useState<(PauseTarget & { detail?: string }) | null>(null)
  const [busy, setBusy] = useState(false)

  const run = async (bot: PauseTarget, interrupt: boolean): Promise<void> => {
    let o: PauseOutcome
    try {
      o = await window.nisso.botPause(bot.name, interrupt)
    } catch (e) {
      showBotToast({ tone: 'bad', text: adminErrorText(e) || t('bots.pauseFlow.pauseFailed', { name: bot.displayName }), detail: adminErrorDetail(e) })
      return
    }
    // Only a live-session 409 asks; the engine counts every bot's sessions on the host, so the question does not
    // claim it is this bot that works.
    if (!o.ok && o.reason === 'live-session' && !interrupt) {
      setLive({ ...bot, detail: o.detail })
      return
    }
    changed()
    onChanged?.()
    if (!o.ok) {
      failToast(o, t('bots.pauseFlow.pauseFailed', { name: bot.displayName }))
      return
    }
    if (o.warn) {
      showBotToast({ tone: 'bad', text: t('bots.pauseFlow.pausedWarn', { name: bot.displayName, warn: o.warn }), action: { label: t('bots.pauseFlow.undo'), run: () => void resumeBot(bot, onChanged) } })
      return
    }
    showBotToast({
      text: t('bots.pauseFlow.paused', { name: bot.displayName }),
      action: { label: t('bots.pauseFlow.undo'), run: () => void resumeBot(bot, onChanged) }
    })
  }

  const dialog = live ? (
    <div className="ba-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && setLive(null)}>
      <div className="ba-confirm" role="alertdialog" aria-modal="true" aria-label={t('bots.pauseFlow.dialogLabel', { name: live.displayName })}>
        <b className="ba-title">{t('bots.pauseFlow.liveTitle', { name: live.displayName })}</b>
        <span className="ba-sub" title={live.detail || undefined}>
          {t('bots.pauseFlow.liveBody')}
        </span>
        <div className="ba-foot">
          <span className="ba-flex" />
          <button type="button" className="ba-btn" disabled={busy} onClick={() => setLive(null)}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="ba-btn is-danger"
            disabled={busy}
            onClick={() => {
              const bot = live
              setBusy(true)
              void run(bot, true).finally(() => {
                setBusy(false)
                setLive(null)
              })
            }}
          >
            {busy ? t('bots.pauseFlow.pausing') : t('bots.pauseFlow.interruptAndPause')}
          </button>
        </div>
      </div>
    </div>
  ) : null

  return { pause: (bot) => run(bot, false), resume: (bot) => resumeBot(bot, onChanged), dialog }
}
