// Telling the bot's own input apart from the owner's in a bot view (the MausBot pattern). Electron reports every CDP
// Input.dispatch* as an `input-event` of the webContents too, within milliseconds, before the command answers. So
// each input command of the bot registers the events it will cause ("echoes"); an input-event that matches one is the
// bot's and is used up, any other decisive event (press, key, wheel, touch) is the owner's: an implicit takeover.

/** Slack after a command answers, for an event Electron reports late. */
export const ECHO_SLACK_MS = 8
/** A dispatched wheel shows up as two mouseWheel events and a scroll gesture, a little later. */
export const SCROLL_SLACK_MS = 20
/** How far a dispatched point and its reported event may be apart, in CSS pixels. */
const POSITION_SLACK = 2

/** Input-event types that mean a person acts (mouse moves alone do not take the browser). */
export const PERSON_INPUT: ReadonlySet<string> = new Set(['mouseDown', 'keyDown', 'rawKeyDown', 'char', 'mouseWheel', 'gestureScrollBegin', 'touchStart'])

const SCROLL_GESTURES = ['gestureScrollBegin', 'gestureScrollUpdate', 'gestureScrollEnd', 'gestureFlingStart', 'gestureFlingCancel']
const MOUSE: Record<string, string> = { mousePressed: 'mouseDown', mouseReleased: 'mouseUp', mouseMoved: 'mouseMove' }
const TOUCH: Record<string, string> = { touchStart: 'touchStart', touchMove: 'touchMove', touchEnd: 'touchEnd', touchCancel: 'touchCancel' }

export interface Echo {
  types: string[]
  x?: number
  y?: number
  /** Any number of matching events (or none) belong to this command. */
  any?: boolean
  slack?: number
}

export interface InputLike {
  type?: string
  x?: number
  y?: number
}

type Params = Record<string, unknown> | undefined

/** The input-events one CDP input command causes in the page it is sent to. */
export function echoesOf(method: string, params: Params): Echo[] {
  const p = params ?? {}
  if (method === 'Input.dispatchMouseEvent') {
    if (p.type === 'mouseWheel') {
      return [
        { types: ['mouseWheel'], slack: SCROLL_SLACK_MS },
        { types: ['mouseWheel'], slack: SCROLL_SLACK_MS },
        { types: ['gestureScrollBegin'], slack: SCROLL_SLACK_MS },
        { types: ['gestureScrollEnd'], slack: SCROLL_SLACK_MS },
        { types: ['gestureScrollUpdate', 'gestureFlingStart', 'gestureFlingCancel'], any: true, slack: SCROLL_SLACK_MS }
      ]
    }
    const type = MOUSE[String(p.type)]
    return type ? [{ types: [type], x: Number(p.x), y: Number(p.y) }] : []
  }
  if (method === 'Input.dispatchKeyEvent') {
    if (p.type === 'keyDown') return [{ types: ['keyDown', 'rawKeyDown'] }, ...(typeof p.text === 'string' && p.text ? [{ types: ['char'] }] : [])]
    if (p.type === 'rawKeyDown') return [{ types: ['rawKeyDown'] }]
    if (p.type === 'char') return [{ types: ['char'] }]
    if (p.type === 'keyUp') return [{ types: ['keyUp'] }]
    return []
  }
  // Inserted text reaches the page as characters, as many as it holds, or none (an IME commit).
  if (method === 'Input.insertText') return [{ types: ['char'], any: true }]
  if (method === 'Input.dispatchTouchEvent') {
    const t = TOUCH[String(p.type)]
    return t
      ? [{ types: [t], any: true }, { types: [...SCROLL_GESTURES, 'gestureTapDown', 'gestureShowPress', 'gestureTap', 'gestureTapCancel'], any: true, slack: SCROLL_SLACK_MS }]
      : []
  }
  return []
}

interface Pending extends Echo {
  until: number
}

export interface Echoes {
  /** The events a command about to be sent will cause; call the returned function when it answers. */
  expect(method: string, params: Params): () => void
  /** True when an input-event is one the bot's command caused; it is then used up. */
  take(input: InputLike | undefined): boolean
  /** Whether any of the bot's input commands still waits for its answer. */
  readonly inFlight: boolean
}

export function createEchoes(now: () => number = Date.now): Echoes {
  let pending: Pending[] = []
  return {
    expect(method, params) {
      const added: Pending[] = echoesOf(method, params).map((e) => ({ ...e, until: Infinity }))
      pending.push(...added)
      return () => {
        const at = now()
        for (const e of added) e.until = at + (e.slack ?? ECHO_SLACK_MS)
      }
    },
    take(input) {
      const at = now()
      pending = pending.filter((e) => e.until >= at)
      const type = input?.type
      if (!type) return false
      const placed = (e: Pending): boolean =>
        e.x === undefined || !Number.isFinite(e.x) || !Number.isFinite(input?.x) ||
        (Math.abs(e.x - Number(input?.x)) <= POSITION_SLACK && Math.abs((e.y ?? 0) - Number(input?.y)) <= POSITION_SLACK)
      let i = pending.findIndex((e) => e.types.includes(type) && placed(e))
      // Electron may report the point in other units: an event of the type while its command still runs is the bot's.
      if (i < 0) i = pending.findIndex((e) => e.types.includes(type) && e.until === Infinity)
      if (i < 0) return false
      if (!pending[i].any) pending.splice(i, 1)
      return true
    },
    get inFlight() {
      return pending.some((e) => e.until === Infinity)
    }
  }
}
