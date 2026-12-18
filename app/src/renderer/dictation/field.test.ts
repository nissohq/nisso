import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { intoField, spaced } from './field'

describe('spaced', () => {
  it.each([
    ['', 'Hi', '', 'Hi', 2],
    ['word', 'Hi', '', ' Hi', 3],
    ['word ', 'Hi', '', 'Hi', 2],
    ['line\n', 'Hi', '', 'Hi', 2],
    ['Yes.', 'Hi', '', ' Hi', 3],
    ['(', 'Hi', ')', 'Hi', 2],
    ['á', 'Hi', 'next', ' Hi ', 3],
    ['', 'Hi', ', next', 'Hi', 2]
  ])('%j + %j + %j', (before, text, after, out, cursor) => {
    expect(spaced(before, text, after)).toEqual({ text: out, cursor })
  })
})

describe('intoField', () => {
  let el: HTMLTextAreaElement
  beforeEach(() => {
    el = document.body.appendChild(document.createElement('textarea'))
    el.value = 'one two three'
  })
  afterEach(() => el.remove())

  it('replaces the selection, tells the page, and puts the cursor after the text', () => {
    const input = vi.fn()
    el.addEventListener('input', input)
    el.setSelectionRange(4, 7)
    expect(intoField(() => el)('2')).toBe(true)
    expect(el.value).toBe('one 2 three')
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 5])
    expect(input).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(el)
  })
  it('does not take the focus from where the owner writes meanwhile', () => {
    const other = document.body.appendChild(document.createElement('input'))
    other.focus()
    intoField(() => el)('2')
    expect(document.activeElement).toBe(other)
    other.remove()
  })
  it('a field that is gone or closed takes nothing', () => {
    expect(intoField(() => null)('x')).toBe(false)
    el.disabled = true
    expect(intoField(() => el)('x')).toBe(false)
    expect(el.value).toBe('one two three')
  })
})
