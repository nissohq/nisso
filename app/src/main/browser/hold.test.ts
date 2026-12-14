import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HoldClock } from './hold'
import { createEchoes, echoesOf, PERSON_INPUT } from './echo'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

const clock = () => {
  const changes: string[] = []
  const h = new HoldClock((p) => changes.push(p))
  return { h, changes }
}

describe('HoldClock', () => {
  it('implicit: Anna’s input takes the browser, 8 s without input gives it back', () => {
    const { h, changes } = clock()
    expect(h.control('p')).toBe('bot')
    h.personInput('p')
    expect(h.control('p')).toBe('user-implicit')
    expect(h.isHeld('p')).toBe(true)
    expect(h.endsAt('p')).toBe(1_000_000 + 8_000)
    vi.advanceTimersByTime(5_000)
    h.personInput('p') // extends
    vi.advanceTimersByTime(7_999)
    expect(h.isHeld('p')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(h.isHeld('p')).toBe(false)
    expect(h.control('p')).toBe('bot')
    expect(changes.length).toBeGreaterThanOrEqual(3)
    expect(h.isHeld('other')).toBe(false)
  })

  it('explicit: lasts until released; 5 min idle gives it back; input resets the idle timer', () => {
    const { h } = clock()
    h.take('p')
    expect(h.control('p')).toBe('user-explicit')
    vi.advanceTimersByTime(299_000)
    h.personInput('p')
    expect(h.control('p')).toBe('user-explicit') // input never downgrades an explicit hold
    vi.advanceTimersByTime(299_999)
    expect(h.isHeld('p')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(h.isHeld('p')).toBe(false)
  })

  it('explicit: Hand back releases at once', () => {
    const { h } = clock()
    h.take('p')
    h.release('p')
    expect(h.control('p')).toBe('bot')
    vi.advanceTimersByTime(600_000)
    expect(h.control('p')).toBe('bot')
  })

  it('an implicit hold becomes explicit on Take over', () => {
    const { h } = clock()
    h.personInput('p')
    h.take('p')
    vi.advanceTimersByTime(9_000)
    expect(h.control('p')).toBe('user-explicit')
  })

  it('window closed: explicit holds end 2 min later; shown again: idle time again', () => {
    const { h } = clock()
    h.take('p')
    h.windowClosed()
    expect(h.endsAt('p')).toBe(1_000_000 + 120_000)
    vi.advanceTimersByTime(119_999)
    expect(h.isHeld('p')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(h.isHeld('p')).toBe(false)

    h.windowClosed()
    h.take('q') // pressed in the app: the window is on screen whatever the last event said
    expect(h.endsAt('q')).toBe(Date.now() + 300_000)
    h.windowClosed()
    expect(h.endsAt('q')).toBe(Date.now() + 120_000)
    h.windowShown()
    expect(h.endsAt('q')).toBe(Date.now() + 300_000)
  })

  it('a stale deadline counts as released even before its timer ran', () => {
    const { h } = clock()
    h.personInput('p')
    vi.setSystemTime(1_000_000 + 8_001) // clock jumped, timer not yet run
    expect(h.isHeld('p')).toBe(false)
  })

  it('profiles are independent', () => {
    const { h } = clock()
    h.take('a')
    expect(h.isHeld('b')).toBe(false)
    h.release('b')
    expect(h.isHeld('a')).toBe(true)
  })
})

describe('echoes', () => {
  it('the bot’s click is its own; a second press at the same place is Anna’s', () => {
    const e = createEchoes()
    const done = e.expect('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20 })
    expect(e.inFlight).toBe(true)
    expect(e.take({ type: 'mouseDown', x: 10.5, y: 20 })).toBe(true)
    done()
    expect(e.inFlight).toBe(false)
    expect(e.take({ type: 'mouseDown', x: 10, y: 20 })).toBe(false)
  })

  it('a press elsewhere is Anna’s once the command answered', () => {
    const e = createEchoes()
    const done = e.expect('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20 })
    done()
    expect(e.take({ type: 'mouseDown', x: 300, y: 300 })).toBe(false)
  })

  it('while the command runs, an event of its type is the bot’s even at another point', () => {
    const e = createEchoes()
    e.expect('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20 })
    expect(e.take({ type: 'mouseDown', x: 20, y: 40 })).toBe(true)
  })

  it('echoes expire a few ms after the answer', () => {
    const e = createEchoes()
    const done = e.expect('Input.dispatchKeyEvent', { type: 'keyDown', text: 'a' })
    done()
    vi.advanceTimersByTime(50)
    expect(e.take({ type: 'keyDown' })).toBe(false)
  })

  it('keys, text, wheel and touch', () => {
    expect(echoesOf('Input.dispatchKeyEvent', { type: 'keyDown', text: 'x' }).map((x) => x.types)).toEqual([['keyDown', 'rawKeyDown'], ['char']])
    expect(echoesOf('Input.insertText', { text: 'abc' })[0]).toMatchObject({ types: ['char'], any: true })
    expect(echoesOf('Input.dispatchMouseEvent', { type: 'mouseWheel' })).toHaveLength(5)
    expect(echoesOf('Input.dispatchTouchEvent', { type: 'touchStart' })[0].types).toEqual(['touchStart'])
    expect(echoesOf('Page.navigate', {})).toEqual([])
    const e = createEchoes()
    e.expect('Input.insertText', { text: 'abc' })
    expect(e.take({ type: 'char' })).toBe(true)
    expect(e.take({ type: 'char' })).toBe(true)
  })

  it('mouse moves never count as Anna taking over', () => {
    expect(PERSON_INPUT.has('mouseMove')).toBe(false)
    expect(PERSON_INPUT.has('mouseDown')).toBe(true)
    expect(PERSON_INPUT.has('mouseWheel')).toBe(true)
  })
})
