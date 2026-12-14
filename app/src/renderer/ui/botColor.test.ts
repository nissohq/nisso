import { hueOf } from '../bots/BotAvatar'
import { botColor, botTint } from './botColor'

test('botColor is hsl from hueOf, 55% / 55%', () => {
  expect(botColor('ember')).toBe(`hsl(${hueOf('ember')} 55% 55%)`)
  expect(botColor('ember')).toBe(botColor('ember'))
})

test('botTint mixes the bot colour into the card token', () => {
  expect(botTint('ember', 18)).toBe(`color-mix(in srgb, ${botColor('ember')} 18%, var(--card))`)
})
