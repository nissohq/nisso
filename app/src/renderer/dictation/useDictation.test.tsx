import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { intoField } from './field'
import { fakeAudio, type FakeAudio } from './test-audio'
import { keptTakes, leaveStart, movePlace, resetTakes, startPlace } from './takes'
import { useDictation } from './useDictation'

let mic: FakeAudio
const transcribe = vi.fn<(pcm: Uint8Array) => Promise<string>>()
beforeEach(() => {
  mic = fakeAudio()
  transcribe.mockReset().mockResolvedValue('Hello there.')
  vi.stubGlobal('nisso', { dictationTranscribe: transcribe })
})
afterEach(() => {
  cleanup()
  resetTakes()
  delete (window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  vi.unstubAllGlobals()
})

const mount = (place = 'a', insert: (text: string) => void | boolean = vi.fn()) => ({ insert, ...renderHook(({ p }) => useDictation(insert, p), { initialProps: { p: place } }) })
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)))
type Hook = { result: { current: ReturnType<typeof useDictation> } }
async function talk(h: Hook, seconds = 1) {
  act(() => h.result.current.toggle())
  await act(() => mic.open())
  act(() => mic.speak(seconds))
}

describe('useDictation', () => {
  it('a press records, the next one gives the text', async () => {
    const h = mount()
    expect(h.result.current).toMatchObject({ state: 'idle', seconds: 0, level: 0 })
    await talk(h, 3)
    expect(h.result.current.state).toBe('recording')
    expect(h.result.current.seconds).toBeGreaterThan(2.9)
    expect(h.result.current.level).toBeGreaterThan(0)
    let answer = (_t: string): void => undefined
    transcribe.mockReturnValue(new Promise((r) => (answer = r)))
    act(() => h.result.current.toggle())
    expect(h.result.current.state).toBe('working')
    expect(transcribe.mock.calls[0][0].byteLength).toBe(96_000)
    answer('Hi.')
    await settle()
    expect(h.insert).toHaveBeenCalledExactlyOnceWith('Hi.')
    expect(h.result.current.state).toBe('idle')
  })

  function Chat({ onSend }: { onSend?: () => void }) {
    const [id, setId] = useState('one')
    const [texts, setTexts] = useState<Record<string, string>>({ one: 'Dear Ann, bye', two: '' })
    const d = useDictation(intoField(() => document.querySelector('textarea')), `chat:${id}`)
    return (
      <form onSubmit={onSend}>
        <textarea value={texts[id]} onChange={(e) => setTexts({ ...texts, [id]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && onSend?.()} />
        <button type="button" onClick={d.toggle}>{d.state}</button>
        <button type="button" onClick={() => setId(id === 'one' ? 'two' : 'one')}>other</button>
      </form>
    )
  }
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox')
  const press = (name: string) => act(() => screen.getByRole('button', { name }).click())

  it('the text lands at the cursor, in the conversation where it was started', async () => {
    let answer = (_t: string): void => undefined
    transcribe.mockReturnValue(new Promise((r) => (answer = r)))
    render(<Chat />)
    field().setSelectionRange(8, 8)
    press('idle')
    await act(() => mic.open())
    act(() => mic.speak(1))
    press('recording')
    press('other')
    answer('hello')
    await settle()
    expect(field().value).toBe('')
    expect(keptTakes()).toMatchObject([{ place: 'chat:one', phase: 'text', text: 'hello' }])
    field().setSelectionRange(0, 0)
    press('other')
    act(() => field().setSelectionRange(8, 8))
    await settle()
    expect(field().value).toBe('Dear Ann hello, bye')
    expect(field().selectionStart).toBe('Dear Ann hello'.length)
    expect(keptTakes()).toEqual([])
  })

  it('it is never sent', async () => {
    const send = vi.fn()
    render(<Chat onSend={send} />)
    press('idle')
    await act(() => mic.open())
    act(() => mic.speak(1))
    press('recording')
    await settle()
    expect(field().value).toContain('Hello there.')
    expect(send).not.toHaveBeenCalled()
  })

  it('cancel sends nothing to the recogniser', async () => {
    const h = mount()
    await talk(h)
    act(() => h.result.current.cancel())
    await settle()
    expect(h.result.current.state).toBe('idle')
    expect(transcribe).not.toHaveBeenCalled()
    expect(h.insert).not.toHaveBeenCalled()
  })

  it('Esc cancels the recording and reaches nobody else; without one it is left alone', async () => {
    const h = mount()
    const others = vi.fn()
    window.addEventListener('keydown', others)
    const esc = () => act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    await talk(h)
    esc()
    expect(h.result.current.state).toBe('idle')
    expect(others).not.toHaveBeenCalled()
    esc()
    expect(others).toHaveBeenCalledOnce()
    expect(transcribe).not.toHaveBeenCalled()
    window.removeEventListener('keydown', others)
  })

  it('Esc that ends a composed letter leaves the recording alone', async () => {
    const h = mount()
    await talk(h)
    act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })))
    expect(h.result.current.state).toBe('recording')
  })

  it('says that it starts until the first sound is there; the others wait already', async () => {
    const h = mount('a')
    const other = mount('b')
    act(() => h.result.current.toggle())
    await act(() => mic.open())
    expect(h.result.current.state).toBe('starting')
    expect(other.result.current.elsewhere).toBe(true)
    act(() => mic.speak(0.1))
    expect(h.result.current.state).toBe('recording')
  })

  it('stopped while it starts: nothing if the microphone was not open yet, a word if it was', async () => {
    const h = mount()
    act(() => h.result.current.toggle())
    act(() => h.result.current.toggle())
    expect(h.result.current).toMatchObject({ state: 'idle', note: undefined })
    await settle()
    act(() => h.result.current.toggle())
    await act(() => mic.open())
    act(() => h.result.current.toggle())
    expect(h.result.current).toMatchObject({ state: 'idle', note: 'nothing' })
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('an insert that throws leaves the text to be copied', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const h = mount('a', () => {
      throw new Error('about Hello there.')
    })
    await talk(h)
    act(() => h.result.current.toggle())
    await settle()
    expect(h.result.current.state).toBe('idle')
    expect(keptTakes()).toMatchObject([{ phase: 'text', text: 'Hello there.' }])
    expect(JSON.stringify(log.mock.calls)).not.toContain('Hello')
    log.mockRestore()
  })

  describe('a field that goes away while it records, whoever took it away', () => {
    it('what was said is written down and kept, and goes in when the field is back', async () => {
      const h = mount()
      await talk(h)
      h.unmount()
      await settle()
      expect(mic.isReleased()).toBe(true)
      expect(transcribe).toHaveBeenCalledOnce()
      expect(h.insert).not.toHaveBeenCalled()
      expect(keptTakes()).toMatchObject([{ phase: 'text', text: 'Hello there.' }])
      const back = mount()
      await settle()
      expect(back.insert).toHaveBeenCalledExactlyOnceWith('Hello there.')
      expect(keptTakes()).toEqual([])
    })
    it('before the first sound: dropped without a word', async () => {
      const h = mount()
      act(() => h.result.current.toggle())
      await act(() => mic.open())
      h.unmount()
      await settle()
      expect(mic.isReleased()).toBe(true)
      expect(transcribe).not.toHaveBeenCalled()
      expect(keptTakes()).toEqual([])
    })
  })

  it('an empty result whose field is gone is told too', async () => {
    let answer = (_t: string): void => undefined
    transcribe.mockReturnValue(new Promise((r) => (answer = r)))
    const h = mount('a')
    await talk(h)
    act(() => h.result.current.toggle())
    h.unmount()
    await settle()
    answer('')
    await settle()
    expect(keptTakes()).toMatchObject([{ place: 'a', phase: 'note', note: 'nothing' }])
  })

  describe('a composer that starts conversations', () => {
    it('keeps its place until it is sent with something dictated: the place goes with the conversation', async () => {
      const home = startPlace('start:')
      expect(startPlace('start:')).toBe(home)
      expect(startPlace('start:p1')).not.toBe(home)
      expect(leaveStart('start:')).toBeUndefined()
      const h = mount(home)
      await talk(h)
      // Sent while it still records: what was said so far goes with it.
      let left: string | undefined
      act(() => void (left = leaveStart('start:')))
      expect(left).toBe(home)
      expect(startPlace('start:')).not.toBe(home)
      h.rerender({ p: startPlace('start:') })
      await settle()
      expect(h.insert).not.toHaveBeenCalled()
      expect(keptTakes()).toMatchObject([{ place: home, text: 'Hello there.' }])
      const chat = mount(home)
      await settle()
      expect(chat.insert).toHaveBeenCalledExactlyOnceWith('Hello there.')
      expect(keptTakes()).toEqual([])
    })
  })

  it('an empty result says that nothing was heard', async () => {
    transcribe.mockResolvedValue('  ')
    const h = mount()
    await talk(h)
    act(() => h.result.current.toggle())
    await settle()
    expect(h.result.current).toMatchObject({ state: 'idle', note: 'nothing' })
    expect(h.insert).not.toHaveBeenCalled()
  })

  it('a failed call keeps the recording for a retry', async () => {
    transcribe.mockRejectedValueOnce(new Error('the link dropped'))
    const h = mount()
    await talk(h, 2)
    act(() => h.result.current.toggle())
    await settle()
    expect(h.result.current.state).toBe('failed')
    act(() => h.result.current.retry())
    expect(h.result.current.state).toBe('working')
    await settle()
    expect(transcribe.mock.calls[1][0]).toEqual(transcribe.mock.calls[0][0])
    expect(transcribe.mock.calls[1][0].byteLength).toBe(64_000)
    expect(h.insert).toHaveBeenCalledExactlyOnceWith('Hello there.')
  })

  it('the microphone is released after stop, cancel and unmount', async () => {
    const a = mount()
    await talk(a)
    act(() => a.result.current.toggle())
    expect(mic.isReleased()).toBe(true)
    await settle()
    await talk(a)
    act(() => a.result.current.cancel())
    expect(mic.isReleased()).toBe(true)
    expect(transcribe).toHaveBeenCalledOnce()
    await talk(a)
    expect(mic.isReleased()).toBe(false)
    a.unmount()
    await settle()
    expect(mic.isReleased()).toBe(true)
  })

  it('a second button does not record at the same time as the first', async () => {
    const a = mount('a')
    const b = mount('b')
    await talk(a)
    expect(b.result.current.elsewhere).toBe(true)
    act(() => b.result.current.toggle())
    await settle()
    expect(mic.getUserMedia).toHaveBeenCalledOnce()
    expect([a.result.current.state, b.result.current.state]).toEqual(['recording', 'idle'])
    act(() => a.result.current.toggle())
    await settle()
    expect(b.insert).not.toHaveBeenCalled()
    expect(b.result.current.elsewhere).toBe(false)
  })

  it('the same conversation in two places: the text goes into the one where the press was, and only once', async () => {
    const a = mount('same')
    const b = mount('same')
    await talk(b)
    act(() => b.result.current.toggle())
    await settle()
    expect(a.insert).not.toHaveBeenCalled()
    expect(b.insert).toHaveBeenCalledOnce()
  })

  it('a field that is built again takes over what is going on (the phone makes its link again)', async () => {
    const a = mount('chat:1')
    await talk(a)
    a.unmount()
    const b = mount('chat:1')
    await settle()
    expect(b.result.current.state).toBe('recording')
    act(() => b.result.current.toggle())
    await settle()
    expect(b.insert).toHaveBeenCalledExactlyOnceWith('Hello there.')
  })

  it('a conversation that gets its id meanwhile keeps its recording', async () => {
    const h = mount('new')
    await talk(h)
    act(() => {
      movePlace('new', 'chat:1')
      h.rerender({ p: 'chat:1' })
    })
    await settle()
    expect(h.result.current.state).toBe('recording')
    act(() => h.result.current.toggle())
    await settle()
    expect(h.insert).toHaveBeenCalledOnce()
  })

  it('a field that cannot take the text leaves it to be copied', async () => {
    const h = mount('a', () => false)
    await talk(h)
    act(() => h.result.current.toggle())
    await settle()
    expect(h.result.current.state).toBe('idle')
    expect(keptTakes()).toMatchObject([{ text: 'Hello there.' }])
  })

  it('the failed recording of a field that is gone is kept too, a note is not', async () => {
    transcribe.mockRejectedValue(new Error('x'))
    const a = mount('a')
    await talk(a)
    act(() => a.result.current.toggle())
    await settle()
    expect(keptTakes()).toEqual([])
    a.unmount()
    await settle()
    expect(keptTakes()).toMatchObject([{ place: 'a', phase: 'failed' }])
    mic.getUserMedia.mockRejectedValue(new DOMException('x', 'NotAllowedError'))
    const b = mount('b')
    act(() => b.result.current.toggle())
    await settle()
    expect(b.result.current).toMatchObject({ state: 'idle', note: 'refused' })
    b.unmount()
    await settle()
    expect(keptTakes()).toHaveLength(1)
  })

  describe('the page goes to the background', () => {
    const hide = () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      act(() => void document.dispatchEvent(new Event('visibilitychange')))
      vi.restoreAllMocks()
    }
    it('on the phone: the recording ends, and what was said becomes text', async () => {
      ;(window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
      transcribe.mockResolvedValue('Said before.')
      const h = mount()
      await talk(h, 2)
      hide()
      expect(mic.isReleased()).toBe(true)
      await settle()
      expect(h.insert).toHaveBeenCalledExactlyOnceWith('Said before.')
    })
    it('in the main window it goes on: another window may just cover it', async () => {
      const h = mount()
      await talk(h)
      hide()
      expect(h.result.current.state).toBe('recording')
    })
  })
})
