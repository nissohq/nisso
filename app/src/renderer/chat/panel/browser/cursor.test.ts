import { expect, it } from 'vitest'
import { hueOf } from '../../../bots/BotAvatar'
import { botHue, cursorPage, labelOf } from '../../../../main/browser/cursor'

it('the cursor uses the renderer bot colour and escapes the label', () => {
  for (const n of ['sage', 'mira', 'vesper', 'abby', 'x']) expect(botHue(n)).toBe(hueOf(n))
  expect(labelOf('sage')).toBe('Sage')
  expect(decodeURIComponent(cursorPage('<b>'))).not.toContain('<b>')
})
