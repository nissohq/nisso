// @vitest-environment node
import { expect, test } from 'vitest'
import { toCommands, toDispatch, toUsage } from './slash'

const CATALOG = {
  categories: [
    { name: 'Session', pairs: [['/new', 'New session'], ['/save', 'Save (usage: /save [name])'], ['/rewind', 'Rewind']] },
    { name: 'Info', pairs: [['/usage', 'Token usage'], ['/login', 'Sign in']] },
    { name: 'Exit', pairs: [['/quit', 'Quit']] }
  ],
  commands: {
    '/new': { argument_mode: 'text', desktop: null },
    '/save': { argument_mode: 'text', desktop: null },
    '/rewind': { argument_mode: null, desktop: 'terminal' },
    '/usage': { argument_mode: null, desktop: null },
    '/login': { argument_mode: null, desktop: 'settings' }
  },
  pairs: [['/zeta', 'Zeta skill'], ['/alpha', 'Alpha skill']],
  skills: { '/zeta': { usage: 1 }, '/alpha': { usage: 3 } }
}

test('catalog: runnable commands with category ids, then skills by name', () => {
  expect(toCommands(CATALOG)).toEqual([
    { name: 'save', description: 'Save', hint: '/save [name]', category: 'session', kind: 'command', takesArg: false },
    { name: 'usage', description: 'Token usage', category: 'info', kind: 'command', takesArg: false },
    { name: 'alpha', description: 'Alpha skill', category: 'skills', kind: 'skill', takesArg: true },
    { name: 'zeta', description: 'Zeta skill', category: 'skills', kind: 'skill', takesArg: true }
  ])
})

test('catalog: garbage in, empty list out', () => {
  expect(toCommands(null)).toEqual([])
  expect(toCommands({ categories: 'x', skills: 3 })).toEqual([])
})

test('dispatch replies map to output / send / prefill / alias; plain exec output is null', () => {
  expect(toDispatch({ output: 'hello' })).toBeNull()
  expect(toDispatch({ type: 'exec', output: 'ok' })).toEqual({ kind: 'output', text: 'ok' })
  expect(toDispatch({ type: 'skill', name: 'x', message: 'FULL PROMPT', display: '/x' })).toEqual({ kind: 'send', message: 'FULL PROMPT', display: '/x' })
  expect(toDispatch({ type: 'send', message: 'go' })).toEqual({ kind: 'send', message: 'go' })
  expect(toDispatch({ type: 'prefill', message: 'draft' })).toEqual({ kind: 'prefill', message: 'draft' })
  expect(toDispatch({ type: 'alias', target: '/usage' })).toEqual({ kind: 'alias', target: 'usage' })
  expect(toDispatch({ type: 'skill', message: '' })).toBeNull()
})

test('usage: context occupancy clamped to the window, optional cache hit', () => {
  expect(toUsage({ context_used: 250_000, context_max: 200_000, input: 10, output: 5, calls: 2, cache_hit_pct: 80 })).toEqual({
    contextUsed: 200_000, contextMax: 200_000, input: 10, output: 5, reasoning: 0, calls: 2, cacheHitPct: 80, compressions: 0
  })
  expect(toUsage({})).toEqual({ contextUsed: 0, contextMax: 0, input: 0, output: 0, reasoning: 0, calls: 0, compressions: 0 })
})

test("the engine's own name in a description is shown as the app's", () => {
  const r = { categories: [{ name: 'Info', pairs: [['/version', 'Show Hermes Agent version']] }] }
  expect(toCommands(r)[0].description).toBe('Show Nisso version')
})
