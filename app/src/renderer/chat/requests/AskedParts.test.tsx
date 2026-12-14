import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../../shared/inbox'
import type { NissoApi } from '../../../shared/ipc'
import type { AskedPart } from '../../../shared/asked'
import { InlineAnswer } from '../../home/InlineAnswer'
import { ApprovalCard } from './ApprovalCard'

/** jsdom lays nothing out: the test says what has been on the screen, and how much of it. */
class FakeObserver {
  static all: FakeObserver[] = []
  seen = new Set<Element>()
  constructor(private cb: (e: { target: Element; isIntersecting: boolean; intersectionRatio: number }[]) => void) {
    FakeObserver.all.push(this)
  }
  observe(el: Element) { this.seen.add(el) }
  unobserve(el: Element) { this.seen.delete(el) }
  disconnect() { this.seen.clear() }
  show(els: Element[], ratio = 1) {
    const mine = els.filter((e) => this.seen.has(e))
    if (mine.length) this.cb(mine.map((target) => ({ target, isIntersecting: ratio > 0, intersectionRatio: ratio })))
  }
}
const chunks = () => [...document.querySelectorAll('[data-chunk]')]
const show = (els: Element[], ratio?: number) => act(() => [...FakeObserver.all].forEach((o) => o.show(els, ratio)))

beforeEach(() => {
  FakeObserver.all = []
  vi.stubGlobal('IntersectionObserver', FakeObserver)
})
afterEach(() => vi.unstubAllGlobals())

const asked: AskedPart[] = [{ kind: 'command', text: Array.from({ length: 60 }, (_, i) => `sor ${i}⏎\n`).join('') }, { kind: 'argument', name: 'cwd', text: '/x' }, { kind: 'reason', text: 'why' }]
const request = (over: object = {}) => ({ id: 'r', method: 'approval', params: { asked, guest: { name: 'Anna', bot: 'Researcher' }, choices: ['once', 'deny'], ...over } })
const once = () => screen.getByRole('button', { name: 'Allow this once' })
const NOTE = /looked through/

test('allowing waits until every bit of the request has been on the screen', async () => {
  const respond = vi.fn(async () => {})
  render(<ApprovalCard request={request()} onRespond={respond} />)
  expect(chunks().length).toBeGreaterThan(60)
  expect(chunks().map((c) => c.textContent).join('')).toBe(`${asked[0].text}cwd/xwhy`)
  expect(once()).toBeDisabled()
  expect(screen.getByText(NOTE)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'No' })).toBeEnabled()
  show([...chunks().slice(0, 10), ...chunks().slice(11)])
  show([chunks()[10]], 0.5)
  expect(once()).toBeDisabled()
  show([chunks()[10]])
  expect(once()).toBeDisabled() // seen, but it is too soon
  await waitFor(() => expect(once()).toBeEnabled(), { timeout: 3000 })
  expect(screen.queryByText(NOTE)).toBeNull()
  await userEvent.click(once())
  expect(respond).toHaveBeenCalledWith('r', { choice: 'once', whole: true })
})

test('it waits again when the request changes', async () => {
  const { rerender } = render(<ApprovalCard request={request()} onRespond={async () => {}} />)
  show(chunks())
  await waitFor(() => expect(once()).toBeEnabled(), { timeout: 3000 })
  rerender(<ApprovalCard request={request()} onRespond={async () => {}} />)
  expect(once()).toBeEnabled()
  rerender(<ApprovalCard request={request({ asked: [...asked, { kind: 'reason', text: 'else' }] })} onRespond={async () => {}} />)
  expect(once()).toBeDisabled()
  show(chunks())
  expect(once()).toBeEnabled()
  rerender(<ApprovalCard request={{ ...request(), id: 'r2' }} onRespond={async () => {}} />)
  expect(once()).toBeDisabled()
})

test('where nothing can tell what was on the screen, it is not allowed', () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  render(<ApprovalCard request={request()} onRespond={async () => {}} />)
  expect(once()).toBeDisabled()
  expect(screen.getByRole('button', { name: 'No' })).toBeEnabled()
})

test('the keyboard can scroll it; what can only be refused needs no scrolling', () => {
  const { container, rerender } = render(<ApprovalCard request={request()} onRespond={async () => {}} />)
  expect(container.querySelector('section')).toHaveAttribute('tabindex', '0')
  rerender(<ApprovalCard request={request({ choices: ['deny'], hidden: true })} onRespond={async () => {}} />)
  expect(screen.queryByText(NOTE)).toBeNull()
})

test("the owner's own approvals wait for nothing", () => {
  render(<ApprovalCard request={{ id: 'r', method: 'approval', params: { command: 'ls', choices: ['once', 'always', 'deny'] } }} onRespond={async () => {}} />)
  expect(screen.getByRole('button', { name: 'Allow once' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Always' })).toBeEnabled()
})

test('inbox waits the same way', () => {
  window.nisso = { chatRespond: vi.fn(), botProfiles: vi.fn(async () => []), bots: vi.fn(async () => []) } as unknown as NissoApi
  const item: InboxItem = { key: 'k', kind: 'chat-approval', title: 'T', who: 'x', at: 1, requestId: 'r', request: { method: 'approval', choices: ['once', 'deny'], asked } }
  render(<InlineAnswer item={item} />)
  const b = screen.getByRole('button', { name: 'Once' })
  expect(b).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled()
  expect(screen.getByText(NOTE)).toBeInTheDocument()
  show(chunks())
  expect(b).toBeEnabled()
})

test('the conversation is named as the place to allow only when it is', () => {
  window.nisso = { chatRespond: vi.fn(), botProfiles: vi.fn(async () => []), bots: vi.fn(async () => []) } as unknown as NissoApi
  const item = (o: object): InboxItem => ({ key: 'k', kind: 'chat-approval', title: 'T', who: 'x', at: 1, requestId: 'r', request: { method: 'approval', choices: ['deny'], asked, cut: true, ...o } })
  const { rerender } = render(<InlineAnswer item={item({})} />)
  expect(screen.getByText(/You can allow it in the conversation/)).toBeInTheDocument()
  rerender(<InlineAnswer item={item({ hidden: true })} />)
  expect(screen.queryByText(/You can allow it in the conversation/)).toBeNull()
  expect(screen.getByText(/Not all of it can be shown/)).toBeInTheDocument()
})

test('a card that only offers refusing says why; a command may run anywhere in the folder', () => {
  const { rerender } = render(<ApprovalCard request={request({ choices: ['deny'], refuseOnly: true })} onRespond={async () => {}} />)
  expect(screen.getByText(/not be for this once only/)).toBeInTheDocument()
  expect(screen.getByText(/any subfolder of the shared folder/)).toBeInTheDocument()
  rerender(<ApprovalCard request={request({ asked: [asked[1]] })} onRespond={async () => {}} />)
  expect(screen.queryByText(/not be for this once only|any subfolder/)).toBeNull()
  window.nisso = { chatRespond: vi.fn(), botProfiles: vi.fn(async () => []), bots: vi.fn(async () => []) } as unknown as NissoApi
  render(<InlineAnswer item={{ key: 'k', kind: 'chat-approval', title: 'T', who: 'x', at: 1, requestId: 'r', request: { method: 'approval', choices: ['deny'], asked, cut: true, refuseOnly: true } }} />)
  expect(screen.getByText(/not be for this once only/)).toBeInTheDocument()
  expect(screen.queryByText(/You can allow it in the conversation/)).toBeNull()
})

test('a name of two alphabets is pointed out', () => {
  render(<ApprovalCard request={request({ asked: [{ kind: 'command', text: 'x', mixed: ['аpple.com'] }] })} onRespond={async () => {}} />)
  expect(screen.getByText(/more than one alphabet/)).toHaveTextContent('аpple.com')
  // with the letter that is not Latin
  expect([...document.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['а'])
})

test('what stands for something unseen is told from the text', () => {
  render(<ApprovalCard request={request({ asked: [{ kind: 'command', text: 'a⏎\nb⏎×3\nc␠×40d\\u202Ee\\u{E0001}f' }] })} onRespond={async () => {}} />)
  expect([...document.querySelectorAll('.asked-sign')].map((m) => m.textContent)).toEqual(['⏎', '⏎×3', '␠×40', '\\u202E', '\\u{E0001}'])
  expect(screen.getByRole('definition')).toHaveTextContent('a⏎ b⏎×3 c␠×40d\\u202Ee\\u{E0001}f')
})

test('the chat says who asks, in the words of inbox', async () => {
  const { container } = render(<ApprovalCard request={request()} onRespond={async () => {}} />)
  expect(screen.getByRole('region', { name: 'for Anna · Researcher' })).toBeInTheDocument()
  expect(screen.getByText('for Anna · Researcher')).toBeInTheDocument()
  expect(container).not.toHaveTextContent('Nisso')
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Allow this once', 'No'])
})
