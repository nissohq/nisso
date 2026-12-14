// @vitest-environment node
import { expect, it } from 'vitest'
import { botLabel, MAIN_BOT_NAME } from './main-bot'

it('the main assistant is Nisso until it gets another name; other bots keep theirs', () => {
  expect(MAIN_BOT_NAME).toBe('Nisso')
  expect(botLabel('default')).toBe('Nisso')
  expect(botLabel('default', 'default')).toBe('Nisso')
  expect(botLabel('', undefined)).toBe('Nisso')
  expect(botLabel('default', ' Ada ')).toBe('Ada')
  expect(botLabel('dev', 'Dev')).toBe('Dev')
  expect(botLabel('dev', '')).toBe('dev')
})
