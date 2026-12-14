import type { BrowserState } from '../../../shared/browser'
import type { CuaStatus } from '../../../shared/screen'
import type { ChatMessage } from '../model'
import { browserDot, computerUseRunning, isComputerUseRequest, screenDot, strongest } from './liveDot'

const b = (over: Partial<BrowserState> = {}): BrowserState => ({ profile: 'default', enabled: true, tabs: [{ id: '1', title: 't', url: 'u', loading: false, active: true }], control: 'bot', ...over })
const cua = (over: Partial<CuaStatus> = {}): CuaStatus => ({ accessibility: true, screenRecording: true, checkedAt: 1, ...over })

test('browser dot: off or empty none, bot watch, Anna green, pending takeover yellow', () => {
  expect(browserDot(null)).toBeNull()
  expect(browserDot(b({ enabled: false }))).toBeNull()
  expect(browserDot(b({ tabs: [] }))).toBeNull()
  expect(browserDot(b())).toBe('watch')
  expect(browserDot(b({ control: 'user-explicit' }))).toBe('user')
  expect(browserDot(b({ control: 'user-implicit' }))).toBe('user')
  const takeover = { id: 'x', profile: 'default', kind: 'sign_in', instruction: 'i', createdAt: 1, expiresAt: 2, status: 'pending' } as const
  expect(browserDot(b({ takeover }))).toBe('waiting')
})

test('screen dot: only where computer_use is on; waiting approval beats a missing permission', () => {
  const ask = [{ id: 'r', method: 'approval', params: { command: 'computer_use: click' } }]
  expect(screenDot(null, cua(), [])).toBeNull()
  expect(screenDot('browser', cua({ screenRecording: false }), [])).toBeNull()
  expect(screenDot('off', cua({ screenRecording: false }), [])).toBeNull()
  expect(screenDot('local', cua({ screenRecording: false }), [])).toBe('perm')
  expect(screenDot('auto', cua({ accessibility: false }), [])).toBe('perm')
  expect(screenDot('local', cua(), [])).toBeNull()
  expect(screenDot('local', cua({ screenRecording: false }), ask)).toBe('waiting')
})

test('only approvals that mention computer_use count', () => {
  expect(isComputerUseRequest({ id: '1', method: 'approval', params: { description: 'Allow computer_use to perform `click`?' } })).toBe(true)
  expect(isComputerUseRequest({ id: '1', method: 'approval', params: { command: 'rm -rf x' } })).toBe(false)
  expect(isComputerUseRequest({ id: '1', method: 'clarify', params: { question: 'computer_use?' } })).toBe(false)
})

test('the strongest dot wins: perm, waiting, user, watch', () => {
  expect(strongest(null, null)).toBeNull()
  expect(strongest('watch', 'user')).toBe('user')
  expect(strongest('user', 'waiting')).toBe('waiting')
  expect(strongest('watch', 'perm', 'waiting')).toBe('perm')
})

const msg = (status: ChatMessage['status'], result?: unknown, toolName = 'computer_use'): ChatMessage => ({
  id: 'm',
  role: 'assistant',
  status,
  parts: [{ type: 'tool-call', toolCallId: 'c', toolName, args: {}, argsText: '', result }]
})

test('a running computer_use call is the screen "watch" dot, after waiting and perm', () => {
  expect(computerUseRunning([msg('pending')])).toBe(true)
  expect(computerUseRunning([msg('pending', 'ok')])).toBe(false)
  expect(computerUseRunning([msg('complete')])).toBe(false)
  expect(computerUseRunning([msg('pending', undefined, 'browser_exec')])).toBe(false)
  expect(computerUseRunning([])).toBe(false)
  expect(screenDot('local', cua(), [], true)).toBe('watch')
  expect(screenDot('browser', cua(), [], true)).toBeNull()
  expect(screenDot('local', cua({ screenRecording: false }), [], true)).toBe('perm')
})
