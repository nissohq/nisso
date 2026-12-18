import { isMobile } from '../mobile/platform'

type Field = HTMLTextAreaElement | HTMLInputElement

/** The text with the spaces that it needs between its neighbours, and where the cursor goes within it. */
export function spaced(before: string, text: string, after: string): { text: string; cursor: number } {
  const lead = /[\p{L}\p{N}.,;:!?…%)\]}”]$/u.test(before) ? ' ' : ''
  const tail = /^[\p{L}\p{N}]/u.test(after) ? ' ' : ''
  return { text: lead + text + tail, cursor: lead.length + text.length }
}

/** Nobody writes anywhere: the cursor may go behind the text. On the phone the keyboard would jump up. */
export const mayFocus = (): boolean => !isMobile() && (!document.activeElement || document.activeElement === document.body)

/** Puts a text at the cursor of a text field, in place of the selection. False when the field cannot take it. */
export const intoField =
  (find: () => Field | null | undefined) =>
  (text: string): boolean => {
    const el = find()
    if (!el || el.disabled || el.readOnly) return false
    const start = el.selectionStart ?? el.value.length
    const end = el.selectionEnd ?? start
    const before = el.value.slice(0, start)
    const after = el.value.slice(end)
    const put = spaced(before, text, after)
    // React sees a change only when the element's own setter makes it.
    const own = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
    Object.getOwnPropertyDescriptor(own.prototype, 'value')!.set!.call(el, before + put.text + after)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    if (mayFocus()) el.focus()
    el.setSelectionRange(start + put.cursor, start + put.cursor)
    return true
  }
