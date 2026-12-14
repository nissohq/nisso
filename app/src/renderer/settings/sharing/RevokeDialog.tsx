import type { TFunction } from 'i18next'
import { useId, useState, type RefObject } from 'react'
import type { GuestView, ShareView } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { Btn } from '../ui'
import { ShDialog } from './parts'
import { useAct } from './useSharing'

interface Props {
  title: string
  /** What ends and what stays. */
  lines: string[]
  yes: string
  yesDelete: string
  /** Said when all of it has stopped, and when not. */
  done: string
  stuck: string
  run: (deleteProfile: boolean) => Promise<{ stopped: boolean }>
  onClose: () => void
  returnTo?: RefObject<HTMLElement | null>
}

/** Asks before access ends, with whether the conversations go too; then says what came of it. */
function EndDialog({ title, lines, yes, yesDelete, done, stuck, run, onClose, returnTo }: Props) {
  const { t } = useT()
  const id = useId()
  const { busy, error, act } = useAct()
  const [del, setDel] = useState(false)
  const [result, setResult] = useState<'stopped' | 'stuck' | null>(null)
  const end = () => act(async () => setResult((await run(del)).stopped ? 'stopped' : 'stuck'))
  return (
    <ShDialog focusTitle title={title} onClose={() => !busy && onClose()} returnTo={returnTo}>
      {result === 'stopped' && (
        <p className="sh-text" role="status">
          {done}
        </p>
      )}
      {result === 'stuck' && (
        <p className="sh-bad" role="alert">
          {stuck}
        </p>
      )}
      {!result && (
        <>
          <ul className="sh-list">
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <label className="sh-check">
            <input type="checkbox" checked={del} disabled={busy} aria-describedby={id} onChange={(e) => setDel(e.target.checked)} />
            {t('sharing.end.delete')}
          </label>
          <p id={id} className={del ? 'sh-bad sh-under' : 'sh-text sh-under'}>
            {del ? t('sharing.end.lost') : t('sharing.end.keptPlain')}
          </p>
        </>
      )}
      {error && (
        <p className="sh-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={onClose}>
          {result ? t('sharing.end.close') : t('common.cancel')}
        </Btn>
        {!result && (
          <Btn danger disabled={busy} onClick={end}>
            {busy ? t('sharing.end.working') : del ? yesDelete : yes}
          </Btn>
        )}
      </div>
    </ShDialog>
  )
}

/** How much a guest taught a bot; null: nothing to speak of. */
export type Taught = number | 'loading' | 'unreadable' | null

const taughtLines = (taught: Taught[], t: TFunction): string[] => [
  ...(taught.some((n) => n !== null && n !== 'unreadable') ? [t('sharing.end.taught')] : []),
  ...(taught.includes('unreadable') ? [t('sharing.end.taughtUnknown')] : [])
]

type Rest = Pick<Props, 'onClose' | 'returnTo'>

/** Takes everything back from a guest. */
export function RevokeDialog({ guest: g, taught, ...rest }: { guest: GuestView; /** Of each bot. */ taught: Taught[] } & Rest) {
  const { t } = useT()
  const folders = [...new Set(g.shares.flatMap((s) => s.folder?.path ?? []))]
  return (
    <EndDialog
      title={t('sharing.end.guestTitle', { guest: g.name })}
      lines={[
        t('sharing.end.guestNow', { guest: g.name }),
        ...folders.map((path) => t('sharing.end.folder', { path })),
        ...taughtLines(taught, t),
        t('sharing.end.again')
      ]}
      yes={t('sharing.end.guestYes')}
      yesDelete={t('sharing.end.guestYesDelete')}
      done={t('sharing.end.guestDone', { guest: g.name })}
      stuck={t('sharing.end.stuck', { guest: g.name })}
      run={(deleteProfile) => window.nisso.sharingRevoke(g.id, { deleteProfile })}
      {...rest}
    />
  )
}

/** Takes one bot back. */
export function EndShareDialog({ share: s, guest, taught, ...rest }: { share: ShareView; guest: string; taught: Taught[] } & Rest) {
  const { t } = useT()
  return (
    <EndDialog
      title={t('sharing.end.shareTitle', { bot: s.botName })}
      lines={[t('sharing.end.shareNow', { guest }), ...(s.folder ? [t('sharing.end.folder', { path: s.folder.path })] : []), ...taughtLines(taught, t)]}
      yes={t('sharing.end.shareYes')}
      yesDelete={t('sharing.end.shareYesDelete')}
      done={t('sharing.end.shareDone', { guest })}
      stuck={t('sharing.end.stuckShare', { guest })}
      run={(deleteProfile) => window.nisso.sharingEndShare(s.id, { deleteProfile })}
      {...rest}
    />
  )
}
