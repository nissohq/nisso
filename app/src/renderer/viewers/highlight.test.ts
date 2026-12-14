import { highlight } from './highlight'

test('a very long line is not tokenized (tokenizeMaxLineLength 2000), short lines still are', async () => {
  const long = 'const a = "' + 'x'.repeat(3000) + '"'
  const t = await highlight(`const b = 1\n${long}`, 'typescript')
  expect(t).not.toBeNull()
  expect(t![0].length).toBeGreaterThan(1)
  expect(t![1]).toHaveLength(1)
  expect(t![1][0].content).toBe(long)
}, 20000)
