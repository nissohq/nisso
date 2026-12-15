import { useState, type MouseEvent } from 'react'
import type { ProjectDecision } from '../../shared/projects'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { decideProposal, useDeciding } from './decideProposal'
import { openProjectDialog } from './ProjectDialog'
import { ProjectMark } from './ProjectMark'
import { ProposalContents, ProposalLeft } from './ProposalContents'
import { proposalNow, useProjects } from './useProjects'
import { useSettled } from './useSettled'
import './projects.css'

/** A longer description is folded. */
const LONG_TEXT = 420
const LONG_LINES = 7

/**
 * A project that a bot proposed, and the owner's decision on it. All that it shows is the app's own record of the
 * proposal. The bot wrote it, so it is plain text. `profile`: the bot that must have proposed it. Nothing for a
 * proposal that is not known, or while the feature is off.
 */
export function ProposalCard({ id, profile }: { id: string; profile?: string }) {
  const { t } = useT()
  const nav = useNav()
  const nameOf = useBotNames()
  const { enabled, proposal, byId } = useProjects()
  const isBusy = useDeciding(id)
  const [error, setError] = useState('')
  const p = enabled ? proposal(id) : null
  const isSettled = useSettled(p?.status === 'waiting' ? `${id} ${JSON.stringify(p.docsNow)}` : null)
  if (!p || (profile !== undefined && p.profile !== profile)) return null

  const isWaiting = p.status === 'waiting'
  // The owner may have edited it.
  const project = p.status === 'created' ? byId(p.projectId) : null
  const shown = project ?? p
  // The second half of a double click belongs to what was here before.
  const isPress = (e: MouseEvent): boolean => e.detail <= 1 && !isBusy && isSettled()
  const decide = (d: ProjectDecision) => (e: MouseEvent) => {
    if (!isPress(e)) return
    setError('')
    decideProposal(id, d).catch((err) => {
      // Decided elsewhere at the same moment: the card shows that.
      if (proposalNow(id)?.status === 'waiting') setError(errorText(err) || t('manage.failed'))
    })
  }
  const status = isWaiting
    ? t('projects.proposal.by', { bot: nameOf(p.profile) })
    : p.status === 'created'
      ? isBusy ? t('projects.proposal.moving') : t('projects.proposal.created')
      : p.status === 'rejected' ? t('projects.proposal.rejected') : t('projects.proposal.replaced')

  return (
    <section className="pj-prop-card" role="group" aria-label={shown.name} aria-busy={isBusy}>
      <div className="pj-prop-head">
        <ProjectMark project={shown} size={32} />
        <div className="pj-prop-who">
          <span className="pj-prop-name">{shown.name}</span>
          <span className="pj-prop-by" role="status">{status}</span>
        </div>
      </div>
      {isWaiting && <Description text={p.description} />}
      {isWaiting && <ProposalContents proposal={p} />}
      {p.status === 'created' && <ProposalLeft proposal={p} />}
      {error && isWaiting && <p className="pd-error" role="alert">{error}</p>}
      {isWaiting && (
        <div className="pj-prop-acts">
          <button type="button" className="pj-prop-btn is-main" disabled={isBusy} onClick={decide({ create: true, seen: p.docsNow })}>{t('projects.proposal.create')}</button>
          <button type="button" className="pj-prop-btn" disabled={isBusy} onClick={(e) => isPress(e) && openProjectDialog({ proposal: p })}>{t('projects.proposal.edit')}</button>
          <button type="button" className="pj-prop-btn" disabled={isBusy} onClick={decide({ create: false })}>{t('projects.proposal.reject')}</button>
        </div>
      )}
      {project && nav.openProject && (
        <div className="pj-prop-acts">
          <button type="button" className="pj-prop-btn" onClick={() => nav.openProject?.(project.id)}>{t('projects.proposal.open')}</button>
        </div>
      )}
    </section>
  )
}

function Description({ text }: { text: string }) {
  const { t } = useT()
  const [isOpen, setOpen] = useState(false)
  const shown = text.trim()
  if (!shown) return <p className="pj-prop-what">{t('projects.proposal.noDescription')}</p>
  const isLong = shown.length > LONG_TEXT || shown.split('\n').length > LONG_LINES
  return (
    <div>
      <p className={isLong && !isOpen ? 'pj-prop-about is-folded' : 'pj-prop-about'}>{shown}</p>
      {isLong && (
        <button type="button" className="pj-prop-more" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
          {isOpen ? t('projects.proposal.less') : t('projects.proposal.whole')}
        </button>
      )}
    </div>
  )
}
