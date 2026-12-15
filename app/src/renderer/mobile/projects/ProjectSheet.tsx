import { useCallback, useLayoutEffect } from 'react'
import { useT } from '../../i18n/I18nProvider'
import { useProjectDialogRequests } from '../../projects/ProjectDialog'
import { ProjectFields } from '../../projects/ProjectFields'
import { ProposalContents } from '../../projects/ProposalContents'
import { useProjectForm, type ProjectDialogRequest } from '../../projects/useProjectForm'
import { useSheets, type SheetView } from '../Sheet'

/** The phone's ProjectDialog: without the folder and the board, which are set on the computer. */
function ProjectSheet({ project, proposal: asked, onSaved, close, hold }: ProjectDialogRequest & SheetView) {
  const { t } = useT()
  const form = useProjectForm({ project, proposal: asked }, (saved) => {
    const tell = (wasLeft: boolean): void => void (saved && onSaved?.(saved, wasLeft))
    if (!close(() => tell(false))) tell(true)
  })
  // Once it is sent, leaving loses nothing: it is done, or a message says that it failed.
  const isHeld = form.isEdited && !form.isBusy
  useLayoutEffect(() => hold(isHeld), [hold, isHeld])
  return (
    <form className="m-pj-form" onSubmit={form.submit}>
      {/* With something there already, the keyboard would only cover it. */}
      <ProjectFields form={form} autoFocus={!project && !asked} />
      <p className="pd-hint">{t('projects.phone.setOnComputer')}</p>
      {form.proposal && <ProposalContents proposal={form.proposal} />}
      {form.error && <p className="m-error" role="alert">{form.error}</p>}
      <button className="m-btn m-btn-primary m-wide" {...form.saveButton}>{project ? t('common.save') : t('projects.dialog.create')}</button>
    </form>
  )
}

/** The phone's ProjectDialogHost: shows as a sheet what `openProjectDialog` asks for. */
export function ProjectSheetHost() {
  const { t } = useT()
  const { openView } = useSheets()
  const open = useCallback(
    (r: ProjectDialogRequest) => openView(t(r.project ? 'projects.dialog.editTitle' : 'projects.dialog.newTitle'), (view) => <ProjectSheet {...r} {...view} />),
    [t, openView]
  )
  useProjectDialogRequests(open)
  return null
}
