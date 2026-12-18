import { addUserMessage, rowsToMessages, type ChatMessage } from '../chat/model'
import { isShown, sinceNow } from './unsent'

const user = (id: number, content: string) => ({ id, role: 'user', content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 }) as never
const shows = (content: string, text: string, files: string[], before: ChatMessage[] = []) =>
  isShown({ text, files, since: sinceNow(before, text, files) }, rowsToMessages([user(9, content)]))
const FILE = '/s/phone/0123456789ab-my film.tar.gz'

test.each([
  ['where it is', `@file:\`${FILE}\``, true],
  ['a copy of the engine', '@file:`.x/attachments/0123456789ab-my film.tar.gz`', true],
  ['a second copy of the same', '@file:`/h/attachments/0123456789ab-my film.tar-2.gz`', true],
  ['sent as bytes, without our prefix', '@file:`/h/attachments/my film.tar.gz`', true],
  ['another file', '@file:/h/attachments/other.gz', false],
  ['no file', '', false]
])('a message with a file is there only with that file: %s', (_n, ref, is) => {
  expect(shows(`Cut it\n${ref}`, 'Cut it', [FILE])).toBe(is)
  expect(shows(`Cut this\n${ref}`, 'Cut it', [FILE])).toBe(false)
})

test('each of its files has to be there', () => {
  const [a, b] = ['/s/0123456789ab-a.txt', '/s/ba9876543210-a.txt']
  expect(shows(`@file:${a}`, '', [a, b])).toBe(false)
  expect(shows(`@file:${a} @file:${b}`, '', [a, b])).toBe(true)
})

test('a bubble that was refused is not waited for, one that may be in is', () => {
  const bubble = addUserMessage([], 'Cut it', [FILE])
  const row = `Cut it\n@file:\`${FILE}\``
  expect(shows(row, 'Cut it', [FILE], bubble)).toBe(false)
  expect(shows(row, 'Cut it', [FILE], bubble.map((m) => ({ ...m, isRefused: true })))).toBe(true)
})
