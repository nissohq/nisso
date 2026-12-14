import { cn } from './utils'

describe('cn', () => {
  it('merges and dedupes tailwind classes', () => {
    expect(cn('px-2', false && 'x', 'px-4')).toBe('px-4')
  })
})
