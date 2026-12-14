import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { StoredRow } from '../../shared/chat'
import { ChatView } from '../chat/ChatView'
import { gate } from '../chat/parts/strangerGate'
import { LIMITS, limitTree } from '../ui/heavy'
import { drawStranger, Markdown } from '../ui/Markdown'
import { BOT, mockGuest, S1, show } from './testApi'

const before = { ...LIMITS }
afterEach(() => {
  gate.reset()
  Object.defineProperties(LIMITS, Object.getOwnPropertyDescriptors(before))
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const row = (id: number, role: string, content: string): StoredRow => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id })
const LIST = '- **a**\n'.repeat(5)
/** From `from` on: a question and an answer of 25 parts each, the answers named by their order. */
const talk = (from: number, n: number): StoredRow[] => Array.from({ length: n }, (_, i) => [row((from + i) * 2, 'user', 'x'), row((from + i) * 2 + 1, 'assistant', `${LIST}- n${from + i}`)]).flat()
async function openIt(rows: StoredRow[], o: object = {}) {
  const m = mockGuest(undefined, { rows, ...o })
  show(<ChatView storedId={S1} profile={BOT} />)
  await waitFor(() => expect(document.querySelectorAll('.msg').length).toBeGreaterThan(0))
  await act(async () => {})
  return m
}
const answers = () => [...document.querySelectorAll('.msg-assistant')]
const drawn = () => answers().filter((x) => x.querySelector('.md')).map((x) => /n(\d+)/.exec(x.textContent!)![1])

describe('one budget for a conversation', () => {
  test('the newest are drawn, the rest is plain; older ones change nothing, a new one does', async () => {
    Object.assign(LIMITS, { conversation: 90 })
    const m = await openIt(talk(10, 8), { hasOlder: true })
    await waitFor(() => expect(drawn()).toEqual(['15', '16', '17']))
    expect(answers()).toHaveLength(8)
    expect(answers()[0].querySelector('.gs-plain')!.textContent).toContain('- **a**')

    m.api.chatOlder.mockResolvedValueOnce({ rows: talk(1, 4), hasOlder: false })
    await userEvent.click(screen.getByRole('button', { name: /arlier/ }))
    await waitFor(() => expect(answers()).toHaveLength(12))
    await act(async () => {})
    expect(drawn()).toEqual(['15', '16', '17'])

    m.emit('message.start', {}, S1)
    m.emit('message.complete', { text: `${LIST}- n18` }, S1)
    await waitFor(() => expect(drawn()).toEqual(['16', '17', '18']))
  })

  test('one that alone is too much takes nothing from it', async () => {
    Object.assign(LIMITS, { conversation: 60, nodes: 40 })
    await openIt([...talk(1, 2), row(9, 'user', 'x'), row(10, 'assistant', `${LIST.repeat(9)}- n9`)])
    await waitFor(() => expect(drawn()).toEqual(['1', '2']))
  })
})

describe('only the newest messages are there at first', () => {
  test('the older ones come when asked for, and the host is asked when there are none left', async () => {
    Object.assign(LIMITS, { shown: 6 })
    const m = await openIt(talk(10, 8), { hasOlder: true })
    const names = () => answers().map((x) => /n(\d+)/.exec(x.textContent!)![1])
    const older = () => userEvent.click(screen.getByRole('button', { name: /arlier/ }))
    expect(names()).toEqual(['15', '16', '17'])
    m.emit('message.start', {}, S1)
    m.emit('message.complete', { text: 'n18 x' }, S1)
    expect(names()).toEqual(['15', '16', '17', '18'])
    await older()
    expect(names()).toEqual(['12', '13', '14', '15', '16', '17', '18'])
    await older()
    expect(names()).toHaveLength(9)
    expect(m.api.chatOlder).not.toHaveBeenCalled()
    m.api.chatOlder.mockResolvedValueOnce({ rows: talk(1, 4), hasOlder: false })
    await older()
    await waitFor(() => expect(names()).toEqual(['2', '3', '4', '10', '11', '12', '13', '14', '15', '16', '17', '18']))
    await older()
    expect(names()).toHaveLength(13)
    expect(screen.queryByRole('button', { name: /arlier/ })).toBeNull()
  })
})

describe('the gate', () => {
  /** A clock on which each parse takes 100 ms. */
  function slow() {
    gate.reset()
    let t = 1000
    let parses = 0
    vi.spyOn(gate, 'now').mockImplementation(() => t)
    Object.defineProperty(LIMITS, 'nodes', { configurable: true, get: () => (parses++, (t += 100), 5000) })
    return { parses: () => parses, pass: (ms: number) => act(async () => { t += ms; await vi.advanceTimersByTimeAsync(ms) }) }
  }

  test('rests four times as long as a parse took, keeps what is drawn, and draws the last text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const m = mockGuest(undefined, { rows: [] })
    show(<ChatView storedId={S1} profile={BOT} />)
    await act(async () => {})
    const s = slow()
    m.emit('message.start', {}, S1)
    m.emit('message.delta', { text: '**a** ' }, S1)
    await act(async () => {})
    expect(s.parses()).toBe(1)
    for (let i = 0; i < 20; i++) m.emit('message.delta', { text: '**b** ' }, S1)
    await s.pass(390)
    expect(s.parses()).toBe(1)
    expect(document.querySelectorAll('.msg-assistant strong')).toHaveLength(1)
    // An own chat waits for nothing.
    const own = render(<Markdown>**own**</Markdown>)
    expect(own.container.querySelector('strong')).not.toBeNull()
    await s.pass(20)
    expect(s.parses()).toBe(2)
    expect(document.querySelectorAll('.msg-assistant strong')).toHaveLength(21)
    await s.pass(5000)
    expect(s.parses()).toBe(2)
  })

  test('opening a conversation goes through it too, newest first; plain until then', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockGuest(undefined, { rows: talk(1, 3).filter((r) => r.role === 'assistant').flatMap((r) => [row(r.id * 10, 'system', '-'), r]) })
    const s = slow()
    show(<ChatView storedId={S1} profile={BOT} />)
    await act(async () => {})
    await act(async () => {})
    expect(drawn()).toEqual(['3'])
    expect(document.querySelectorAll('.gs-plain')).toHaveLength(2)
    await s.pass(410)
    expect(drawn()).toEqual(['2', '3'])
    await s.pass(510)
    expect(drawn()).toEqual(['1', '2', '3'])
  })
})

describe('what every use of a reference would copy', () => {
  const long = `https://a.hu/${'x'.repeat(2500)}`

  test('too long an address or title is taken out before that', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'definition', identifier: 'a', url: long, title: 'x'.repeat(2500) },
        { type: 'link', url: long, title: 'good', children: [] },
        { type: 'image', url: long, title: null },
        { type: 'link', url: 'https://a.hu/', title: null, children: [] }
      ]
    }
    limitTree()(tree)
    expect(tree.children.map((x) => [x.url, x.title])).toEqual([['', null], ['', 'good'], ['', null], ['https://a.hu/', null]])
  })

  test('and a long one counts as often as it is used', () => {
    const text = (n: number) => `${'[a] ![a] '.repeat(n)}\n\n[a]: https://a.hu/${'x'.repeat(1500)} "${'y'.repeat(1500)}"`
    Object.assign(LIMITS, { nodes: 1000 })
    expect(drawStranger(text(5))).not.toBeNull()
    expect(drawStranger(text(40))).toBeNull()
  })
})

test('a table of a hundred rows and ten columns is drawn', async () => {
  const r = (c: string) => `|${` ${c} |`.repeat(10)}\n`
  const t = `${r('Name')}${r('---')}${r('`64_000`').repeat(100)}`
  expect(drawStranger(t)!.cost).toBeLessThan(3000)
  await openIt([row(1, 'assistant', t)])
  await waitFor(() => expect(document.querySelectorAll('td')).toHaveLength(1000))
})
