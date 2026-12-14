import { TaskPanel } from '../../tasks/TaskPanel'

/**
 * The ONE place where the chat side panel shows a task sheet: the shared Tasks task panel (tasks/TaskPanel).
 */
export function TaskDetail({ board, taskId, onClose }: { board: string; taskId: string; onClose: () => void }) {
  return <TaskPanel board={board} taskId={taskId} onClose={onClose} />
}

/** Route the "Open in Tasks" footer goes to (the Tasks route). */
export const TASKS_ROUTE = 'tasks' as const
