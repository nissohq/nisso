// What a card for the owner says first, and what only the bots read.

/** A tool's name, the id of a task or a question, a signal: words the owner never needs on a card. */
export const MACHINE_TEXT = /\b(?:ask|message)_owner\b|\bget_owner_answer\b|\brecord_owner_answer\b|\b(?:task|ask)_id\b|\bkanban_block\b|\bneeds_input\b|\bt_[0-9a-f]{8}\b|\{\s*"type"\s*:/i

/** Up to this long a text is its own headline. */
const SHORT = 280
const SENTENCE = /[^.!?\n]+(?:[.!?]+(?=\s|$)|$)/g

/**
 * The headline of a bot's text and the rest, which the card folds away. The headline is the first paragraph when that is
 * short, or else the first sentence that is written for the owner: one about tools and ids goes to the rest. `rest` is
 * empty when the whole text is short enough to read at once: `short` letters (a row has room for fewer).
 */
export function splitHeadline(text: string, short = SHORT): { head: string; rest: string } {
  const all = text.trim()
  if (all.length <= short) return { head: all, rest: '' }
  const [first, ...more] = all.split(/\n\s*\n/)
  if (first.length <= short && !MACHINE_TEXT.test(first)) return { head: first.trim(), rest: more.join('\n\n').trim() }
  const sentences = all.match(SENTENCE)?.map((s) => s.trim()).filter(Boolean) ?? []
  const head = sentences.find((s) => s.length >= 20 && s.length <= short && !MACHINE_TEXT.test(s))
  if (!head) return { head: all, rest: '' }
  const at = all.indexOf(head)
  const rest = (all.slice(0, at) + ' ' + all.slice(at + head.length)).replace(/[ \t]{2,}/g, ' ').trim()
  return { head, rest }
}
