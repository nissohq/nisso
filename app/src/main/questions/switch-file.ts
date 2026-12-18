import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StateFile } from '../state-file'

/** The engine reads these names in its root home (the same ones are in its patch, `nisso_board.py`). */
export const QUESTIONS_FILE = 'nisso-questions.json'
export const KANBAN_FILE = 'nisso-kanban.json'

/**
 * Tells the engine how a switch of the owner stands. Atomic, and only for an engine that the app owns (`null` otherwise).
 * Nothing is written when the file is right already, or when the engine has no home yet: its installer makes that, and this
 * is called again when the engine comes up.
 */
function writeSwitch(file: string, engineHome: string | null, enabled: boolean): void {
  if (!engineHome || !existsSync(engineHome)) return
  const path = join(engineHome, file)
  const text = JSON.stringify({ v: 1, enabled })
  try {
    if (lstatSync(path).isFile() && readFileSync(path, 'utf8') === text) return
  } catch {
    // Missing or unreadable: written below.
  }
  new StateFile(path).write({ v: 1, enabled }, 0o600)
}

/** Whether bots answer each other's questions. */
export const writeQuestionSwitch = (engineHome: string | null, enabled: boolean): void => writeSwitch(QUESTIONS_FILE, engineHome, enabled)
/** Whether there is a kanban: the engine then makes the cards of what the bots work on, else it refuses new tasks by bots. */
export const writeKanbanSwitch = (engineHome: string | null, enabled: boolean): void => writeSwitch(KANBAN_FILE, engineHome, enabled)
