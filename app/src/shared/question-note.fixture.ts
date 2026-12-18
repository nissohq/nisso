// Test-only helper: the engine's own text of a bot's question, read from its source, so that the two cannot drift apart.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withoutQuestionTags } from './question-note'

/** `question_text` with the names of its values in braces. */
export const QUESTION_TEMPLATE = /return f"""(<nisso-question>[\s\S]*?)"""/.exec(readFileSync(join(process.cwd(), 'engine/board/nisso_board.py'), 'utf8'))?.[1] ?? ''

export function questionText(who: string, title: string, question: string): string {
  const values: Record<string, string> = { who, title, question, board: 'default', task_id: 't_4b347541' }
  return QUESTION_TEMPLATE.replace(/\{(\w+)\}/g, (_m, name: string) => withoutQuestionTags(values[name]))
}
