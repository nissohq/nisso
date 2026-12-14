// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { accountName, defaultOwnerName } from './user-name'

describe('accountName', () => {
  it('uses id -F on macOS', () => expect(accountName('login', () => 'Kovács Anna\n', 'darwin')).toBe('Kovács Anna'))
  it('falls back to dscl RealName', () => {
    const exec = (c: string) => {
      if (c === 'id') throw new Error('x')
      return 'RealName:\n Kovács Anna\n'
    }
    expect(accountName('login', exec, 'darwin')).toBe('Kovács Anna')
  })
  it('falls back to the username', () => {
    expect(accountName('login', () => { throw new Error('x') }, 'darwin')).toBe('login')
    expect(accountName('login', () => 'Név', 'linux')).toBe('login')
  })
})

describe('defaultOwnerName', () => {
  it('Hungarian names put the given name last', () => expect(defaultOwnerName('Kovács Anna', 'hu-HU')).toBe('Anna'))
  it('other locales put it first', () => expect(defaultOwnerName('John Smith', 'en-US')).toBe('John'))
  it('a single word is the name', () => expect(defaultOwnerName('  Anna ', 'hu')).toBe('Anna'))
  it('empty input gives the login name', () => expect(defaultOwnerName('  ', 'hu-HU', 'login')).toBe('login'))
})
