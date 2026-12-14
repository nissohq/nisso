import { CHAT_MIN_WIDTH, LIVE_WIDTH, NARROW_WIDTH, TAB_KEY, WIDTH_KEY, clampWidth, isLiveTab, maxWidth, panelWidth, readTab, readWidth, writeTab, writeWidth } from './infoLayout'

beforeEach(() => localStorage.clear())

test('only Browser and Screen are live tabs', () => {
  expect(['tasks', 'artifacts', 'browser', 'screen'].map((t) => isLiveTab(t as never))).toEqual([false, false, true, true])
})

test('the remembered tab accepts the four values and falls back to Tasks', () => {
  expect(readTab()).toBe('tasks')
  for (const t of ['tasks', 'artifacts', 'browser', 'screen'] as const) {
    writeTab(t)
    expect(localStorage.getItem(TAB_KEY)).toBe(t)
    expect(readTab()).toBe(t)
  }
  localStorage.setItem(TAB_KEY, 'bogus')
  expect(readTab()).toBe('tasks')
})

test('width is 360 on the task tabs and the remembered (default 584) on the live tabs', () => {
  expect(panelWidth('tasks', 700)).toBe(NARROW_WIDTH)
  expect(panelWidth('artifacts', 700)).toBe(NARROW_WIDTH)
  expect(panelWidth('browser', 700)).toBe(700)
  expect(readWidth()).toBe(LIVE_WIDTH)
  expect(LIVE_WIDTH).toBe(584)
})

test('a dragged width is remembered; garbage and too-small values are ignored', () => {
  writeWidth(640.4)
  expect(localStorage.getItem(WIDTH_KEY)).toBe('640')
  expect(readWidth()).toBe(640)
  localStorage.setItem(WIDTH_KEY, '120')
  expect(readWidth()).toBe(LIVE_WIDTH)
  localStorage.setItem(WIDTH_KEY, 'x')
  expect(readWidth()).toBe(LIVE_WIDTH)
})

test('the chat keeps 400 px: the panel is clamped between 360 and (chat − 400)', () => {
  expect(maxWidth(1000)).toBe(600)
  expect(clampWidth(900, 1000)).toBe(600)
  expect(clampWidth(100, 1000)).toBe(NARROW_WIDTH)
  expect(clampWidth(500, 1000)).toBe(500)
  // a window too narrow for both: the panel keeps its minimum
  expect(clampWidth(584, 700)).toBe(NARROW_WIDTH)
  expect(CHAT_MIN_WIDTH).toBe(400)
})
