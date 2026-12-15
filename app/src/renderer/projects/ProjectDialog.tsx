import { ChevronDown, Folder, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useEffect, useState } from 'react'
import type { BoardInfo } from '../../shared/home'
import { useT } from '../i18n/I18nProvider'
import { useDocsRoot } from './docsRoot'
import { ProjectFields } from './ProjectFields'
import { ProposalContents } from './ProposalContents'
import { NEW_BOARD, useProjectForm, type ProjectDialogRequest } from './useProjectForm'
import { useProjects } from './useProjects'
import './projects.css'

export type { ProjectDialogRequest }

interface Props extends ProjectDialogRequest {
  onClose: () => void
}

function useBoards(): BoardInfo[] {
  const [boards, setBoards] = useState<BoardInfo[]>([])
  useEffect(() => {
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.boards?.())
      .then((b) => live && setBoards(Array.isArray(b) ? b : []))
      // A new board can still be chosen.
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return boards
}

/** A new project, or the editing of one. */
export function ProjectDialog({ project, proposal: asked, onSaved, onClose }: Props) {
  const { t } = useT()
  const { projects } = useProjects()
  const form = useProjectForm({ project, proposal: asked }, (saved) => {
    onClose()
    if (saved) onSaved?.(saved)
  })
  const { folder, board, proposal } = form
  const root = useDocsRoot().split(/[\\/]/).filter(Boolean).pop() ?? ''
  const boards = useBoards()
  const ownerOf = (slug: string) => projects.find((p) => p.board === slug && p.id !== project?.id)
  // A board that was made on the other machine is not in this one's list.
  const listed = board && !boards.some((b) => b.slug === board) ? [{ slug: board, name: board }, ...boards] : boards

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="pd-backdrop" />
        {/* A click beside it must not throw away what was written. */}
        <Dialog.Content className="pd" aria-describedby={undefined} onInteractOutside={(e) => form.isEdited && e.preventDefault()}>
          <form className="pd-form" onSubmit={form.submit}>
            <div className="pd-head">
              <Dialog.Title className="pd-title">{project ? t('projects.dialog.editTitle') : t('projects.dialog.newTitle')}</Dialog.Title>
              <Dialog.Close type="button" className="pd-x" aria-label={t('common.close')}>
                <X size={16} aria-hidden="true" />
              </Dialog.Close>
            </div>
            <div className="pd-body">
              <ProjectFields form={form} autoFocus />
              <div className="pd-pair">
                <div className="pd-field">
                  <label className="pd-label" htmlFor="pd-folder">{t('projects.dialog.folder')}</label>
                  <span className="pd-input pd-boxed">
                    <Folder size={15} strokeWidth={1.8} aria-hidden="true" />
                    {root && <span className="pd-root">{root} /</span>}
                    <input id="pd-folder" value={folder} spellCheck={false} onChange={(e) => form.setFolder(e.target.value)} />
                  </span>
                </div>
                <div className="pd-field">
                  <label className="pd-label" htmlFor="pd-board">{t('projects.dialog.board')}</label>
                  <span className="pd-input pd-boxed">
                    <select id="pd-board" value={board} onChange={(e) => form.setBoard(e.target.value)}>
                      <option value={NEW_BOARD}>{t('projects.dialog.newBoard')}</option>
                      {listed.map((b) => {
                        const owner = ownerOf(b.slug)
                        return (
                          <option key={b.slug} value={b.slug} disabled={!!owner}>
                            {owner ? t('projects.dialog.boardTaken', { board: b.name || b.slug, project: owner.name }) : b.name || b.slug}
                          </option>
                        )
                      })}
                    </select>
                    <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                </div>
              </div>
              {project && folder !== project.folder && <span className="pd-hint">{t('projects.dialog.folderMoved')}</span>}
              {proposal && <ProposalContents proposal={proposal} />}
              {form.error && <p className="pd-error" role="alert">{form.error}</p>}
            </div>
            <div className="pd-foot">
              <Dialog.Close type="button" className="pd-btn">{t('common.cancel')}</Dialog.Close>
              <button className="pd-btn pd-save" {...form.saveButton}>{project ? t('common.save') : t('projects.dialog.create')}</button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

const OPEN_EVENT = 'nisso:open-project-dialog'

/** Opens the dialog over any page: the computer's (`ProjectDialogHost`) or the phone's sheet (`ProjectSheetHost`). */
export function openProjectDialog(request: ProjectDialogRequest = {}): void {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: request }))
}

/** For the one host of the window, which shows what `openProjectDialog` asks for. */
export function useProjectDialogRequests(onRequest: (r: ProjectDialogRequest) => void): void {
  useEffect(() => {
    const open = (e: Event) => onRequest((e as CustomEvent<ProjectDialogRequest>).detail)
    window.addEventListener(OPEN_EVENT, open)
    return () => window.removeEventListener(OPEN_EVENT, open)
  }, [onRequest])
}

/** Owns the dialog for the whole window: the menu or the row that asked for it may be gone by the time it is saved. */
export function ProjectDialogHost() {
  const [request, setRequest] = useState<ProjectDialogRequest | null>(null)
  useProjectDialogRequests(setRequest)
  return request && <ProjectDialog {...request} onClose={() => setRequest(null)} />
}
