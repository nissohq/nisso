import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { decodeError } from '../../shared/i18n/errors'
import { cleanProjectDescription, cleanProjectName, PROJECT_COLORS, projectSlug, type Project, type ProjectInput, type ProjectPatch, type ProjectProposal } from '../../shared/projects'
import { showBotToast } from '../bots/actions/toast'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { decideProposal } from './decideProposal'
import { refreshProjects, useProjects } from './useProjects'
import { useSettled } from './useSettled'

export interface ProjectDialogRequest {
  /** The project to edit; left out: a new one. */
  project?: Project
  /** Saving creates the project that a bot proposed, as it was edited here; otherwise it goes on waiting. */
  proposal?: ProjectProposal
  /** Always called when it was saved. `wasLeft`: the dialog was closed before that, so this must not take the owner anywhere. */
  onSaved?: (p: Project, wasLeft?: boolean) => void
}

export const NEW_BOARD = ''

/** The project is the one that was asked for with this. */
const isMadeOf = (p: Project, input: ProjectInput): boolean =>
  p.name === cleanProjectName(input.name) &&
  p.color === input.color &&
  p.description === cleanProjectDescription(input.description) &&
  (!input.board || p.board === input.board) &&
  (!input.folder || p.folder === input.folder)

/**
 * What is written about a project, and its saving: the same for the computer's dialog and the phone's sheet.
 * `onDone`: there is nothing more to do here; `saved`: the project that was made or changed, not for a proposal.
 */
export function useProjectForm({ project, proposal: asked }: ProjectDialogRequest, onDone: (saved?: Project) => void) {
  const { t } = useT()
  const { projects, proposal: proposalOf } = useProjects()
  // As it is now: what is at its paths can change while the dialog is open.
  const proposal = asked && (proposalOf(asked.id) ?? asked)
  const isSettled = useSettled(proposal ? JSON.stringify(proposal.docsNow ?? null) : null)
  const base = project ?? asked
  const [name, setName] = useState(base?.name ?? '')
  // Null: the one that the store gives to the next project.
  const [pickedColor, setColor] = useState<string | null>(base?.color ?? null)
  const [description, setDescription] = useState(base?.description ?? '')
  // Null: it still follows the name.
  const [ownFolder, setFolder] = useState<string | null>(project?.folder ?? null)
  const [board, setBoard] = useState(project?.board ?? NEW_BOARD)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // What was sent with a press on a proposal that got no answer: it may have been done all the same.
  const [sent, setSent] = useState<ProjectInput[]>([])
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = true
    return () => void (isShown.current = false)
  }, [])

  const color = pickedColor ?? PROJECT_COLORS[projects.length % PROJECT_COLORS.length]
  const isNamed = cleanProjectName(name) !== ''
  // The same folder that the store picks when it is left to it.
  const suggested = isNamed ? projectSlug(cleanProjectName(name), projects.flatMap((p) => [p.slug, p.folder.split('/')[0].toLowerCase()])) : ''
  const folder = ownFolder ?? suggested
  const isEdited =
    name !== (base?.name ?? '') ||
    description !== (base?.description ?? '') ||
    pickedColor !== (base?.color ?? null) ||
    ownFolder !== (project?.folder ?? null) ||
    board !== (project?.board ?? NEW_BOARD)

  const ownBoard = board || null
  const input: ProjectInput = { name, color, description, board: ownBoard, ...(ownFolder !== null ? { folder } : {}) }
  const made = proposal?.status === 'created' ? projects.find((p) => p.id === proposal.projectId) : undefined
  // Not when something was written here since, or when it became another project on another device.
  const isDone = !!made && sent.some((x) => isMadeOf(made, x)) && isMadeOf(made, input)
  useEffect(() => {
    if (isDone) onDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDone])

  const save = async (): Promise<void> => {
    if (busy || !isNamed) return
    setBusy(true)
    setError('')
    try {
      if (proposal) {
        await decideProposal(proposal.id, { create: true, input, seen: proposal.docsNow })
        onDone()
        return
      }
      // Only what was changed here: the rest may have been changed on another device since.
      const patch: ProjectPatch = project
        ? {
            ...(name !== project.name ? { name } : {}),
            ...(color !== project.color ? { color } : {}),
            ...(description !== project.description ? { description } : {}),
            ...(folder !== project.folder ? { folder } : {}),
            ...(ownBoard !== project.board ? { board: ownBoard } : {})
          }
        : {}
      const isSame = Object.keys(patch).length === 0
      const saved = !project ? await window.nisso.projectCreate(input) : isSame ? project : await window.nisso.projectUpdate(project.id, patch)
      void refreshProjects()
      onDone(saved)
    } catch (err) {
      setError(errorText(err))
      if (!isShown.current) showBotToast({ tone: 'bad', text: errorText(err) || t('manage.failed') })
      setBusy(false)
      if (proposal && decodeError(err)?.code !== 'projects.decided') setSent((l) => [...l, input])
    }
  }

  const submit = (e: FormEvent): void => {
    e.preventDefault()
    // The dialog can stand in another form's tree (a portal passes React's events on).
    e.stopPropagation()
    // Enter in a field creates nothing that a bot proposed: it may be the one that opened the dialog.
    if (!proposal) void save()
  }
  const pressed = {
    onClick: (e: MouseEvent) => void (e.detail <= 1 && isSettled() && save()),
    onKeyDown: (e: KeyboardEvent) => void (e.repeat && e.preventDefault())
  }
  return {
    name, setName, color, setColor, description, setDescription, folder, setFolder, board, setBoard,
    proposal, isEdited, isBusy: busy, error, submit,
    /** What the button that saves takes. */
    saveButton: { type: proposal ? ('button' as const) : ('submit' as const), disabled: busy || !isNamed, ...(proposal ? pressed : {}) }
  }
}

export type ProjectForm = ReturnType<typeof useProjectForm>
