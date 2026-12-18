import { expect, it, vi } from 'vitest'

it('passes on the sound of the first channel in blocks, and goes on while there is none', async () => {
  const posted: (Float32Array | null)[] = []
  let made: (new () => { port: { onmessage?: () => void }; process(inputs: Float32Array[][]): boolean }) | undefined
  vi.stubGlobal('AudioWorkletProcessor', class { port = { postMessage: (b: Float32Array | null) => void posted.push(b) } })
  vi.stubGlobal('registerProcessor', (_name: string, c: typeof made) => void (made = c))
  await import('./pcm-worklet')
  const p = new made!()
  expect(p.process([[]])).toBe(true)
  for (let i = 0; i < 17; i++) expect(p.process([[new Float32Array(128).fill(i)]])).toBe(true)
  expect(posted.map((b) => b?.length)).toEqual([1024, 1024])
  expect([posted[0]![0], posted[0]![1023], posted[1]![0]]).toEqual([0, 7, 8])
  // The end: the half-filled block too, then the word that nothing comes any more.
  p.port.onmessage!()
  expect(posted.slice(2).map((b) => b && [b.length, b[0]])).toEqual([[128, 16], null])
  p.port.onmessage!()
  expect(posted.slice(4)).toEqual([null])
  vi.unstubAllGlobals()
})
