// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MAX_PCM } from '../../shared/dictation'
import { createRecognizer } from './recognizer'

/**
 * The real worker with the real model. `NISSO_DICTATION_MODEL`: its folder. `NISSO_DICTATION_AUDIO`: a folder with
 * hu.wav (the sentence below) and hu300.wav (5 minutes), both 16 kHz, 16-bit, mono. Neither is in the repository.
 */
const MODEL = process.env.NISSO_DICTATION_MODEL
const AUDIO = process.env.NISSO_DICTATION_AUDIO

/** The samples of a WAV file: the body of its `data` chunk. */
function wav(name: string): Uint8Array {
  const b = fs.readFileSync(join(AUDIO!, name))
  let at = 12
  while (b.toString('latin1', at, at + 4) !== 'data') at += 8 + b.readUInt32LE(at + 4)
  return b.subarray(at + 8, at + 8 + b.readUInt32LE(at + 4))
}

/** The memory of this process's dictation worker now, in bytes. */
function workerMemory(): number {
  const rows = execFileSync('ps', ['-axo', 'ppid=,rss=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
  const mine = rows.map((r) => r.trim().split(/\s+/)).filter(([ppid, , ...cmd]) => Number(ppid) === process.pid && cmd.join(' ').includes('dictation/worker'))
  return Math.max(0, ...mine.map(([, rss]) => Number(rss) * 1024))
}

/** The same noise in every run, between -0.5 and 0.5. */
let seed = 1
const noise = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647 - 0.5

describe.skipIf(!MODEL)('the recogniser with the real model', () => {
  const rec = createRecognizer({ modelDir: MODEL! })
  afterAll(() => rec.stop())

  it.skipIf(!AUDIO)('a known Hungarian sentence', { timeout: 120_000 }, async () => {
    const { text } = await rec.transcribe(wav('hu.wav'))
    expect(text).toContain('nézd át a tegnapi ajánlatot')
  })

  it('10 s of silence gives nothing', { timeout: 120_000 }, async () => {
    expect((await rec.transcribe(new Uint8Array(10 * 32_000))).text).toBe('')
  })

  // The model hears "Yeah." or "Thank you." in short sound without speech (audible.ts); one sample alone aborts it.
  it('a cough, faint noise and a moment of sound give nothing', { timeout: 120_000 }, async () => {
    const said: string[] = []
    const hear = async (seconds: number, level: (t: number) => number): Promise<void> => {
      const sound = Int16Array.from({ length: Math.ceil(seconds * 16_000) }, (_, i) => noise() * level(i / 16_000) * 32_767)
      said.push((await rec.transcribe(new Uint8Array(sound.buffer))).text)
    }
    for (const seconds of [0.00001, 0.01, 0.2, 0.5, 0.7, 1, 2, 5, 11]) {
      await hear(seconds, () => 0.0002)
      await hear(seconds, () => 0.01)
    }
    for (const seconds of [0.5, 0.7, 0.9, 2]) await hear(seconds, (t) => (t < 0.15 ? 0.001 : Math.exp(-(t - 0.15) * 9)))
    expect(said.filter(Boolean)).toEqual([])
  })

  it.skipIf(!AUDIO)('5 minutes stay under 3 GB', { timeout: 300_000 }, async () => {
    const sound = wav('hu300.wav').subarray(0, MAX_PCM)
    let most = 0
    const watch = setInterval(() => (most = Math.max(most, workerMemory())), 250)
    const { text, ms } = await rec.transcribe(sound).finally(() => clearInterval(watch))
    console.info(`5 minutes: ${ms} ms, ${Math.round(most / 1e6)} MB`)
    expect(text.split(' ').length).toBeGreaterThan(300)
    expect(most).toBeGreaterThan(500e6)
    expect(most).toBeLessThan(3e9)
  })
})

it('the real worker says why it cannot work: a model that is not there', { timeout: 60_000 }, async () => {
  const rec = createRecognizer({ modelDir: '/nowhere' })
  const tone = Int16Array.from({ length: 16_000 }, (_, i) => 8000 * Math.sin(i / 5))
  await expect(rec.transcribe(new Uint8Array(tone.buffer))).rejects.toThrow(/speech model could not be loaded/)
  await rec.stop()
})
