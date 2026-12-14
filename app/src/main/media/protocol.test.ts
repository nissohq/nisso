// @vitest-environment node
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { mediaUrlOf } from '../../shared/media'
import { createMediaHandler, mediaPathOf, parseRange } from './protocol'

let home: string
let handle: (req: Request) => Promise<Response>
const get = (url: string, headers: Record<string, string> = {}) => handle(new Request(url, { headers }))

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'media-proto-'))
  mkdirSync(join(home, 'k'))
  mkdirSync(join(home, '.ssh'))
  mkdirSync(join(home, 'userdata'))
  writeFileSync(join(home, 'k', 'Picture 1.png'), Buffer.from('0123456789'))
  writeFileSync(join(home, 'k', 'v.mp4'), Buffer.from('abcdefghij'))
  writeFileSync(join(home, 'k', 'notes.txt'), 'secret')
  writeFileSync(join(home, '.ssh', 'id.png'), 'x')
  writeFileSync(join(home, 'userdata', 'a.png'), 'x')
  symlinkSync(join(home, 'k', 'notes.txt'), join(home, 'k', 'sneaky.png'))
  handle = createMediaHandler({ home, sensitiveDirs: () => [join(home, 'userdata')] })
})

describe('mediaPathOf', () => {
  it('decodes our own urls and expands ~', () => {
    expect(mediaPathOf(mediaUrlOf('/a b/Picture.png'), '/h')).toBe('/a b/Picture.png')
    expect(mediaPathOf('nisso-media://local/~/x.png', '/h')).toBe('/h/x.png')
    expect(mediaPathOf('nisso-media://local/a/../../etc/x.png', '/h')).toBe('/etc/x.png')
    expect(mediaPathOf('nisso-media://other/a.png', '/h')).toBeNull()
    expect(mediaPathOf('https://local/a.png', '/h')).toBeNull()
  })
})

describe('parseRange', () => {
  it('handles open, closed, suffix and bad ranges', () => {
    expect(parseRange(null, 10)).toBeNull()
    expect(parseRange('bytes=2-4', 10)).toEqual({ start: 2, end: 4 })
    expect(parseRange('bytes=5-', 10)).toEqual({ start: 5, end: 9 })
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    expect(parseRange('bytes=8-100', 10)).toEqual({ start: 8, end: 9 })
    expect(parseRange('bytes=10-', 10)).toBe('bad')
  })
})

describe('media handler', () => {
  it('serves a media file with its type', async () => {
    const r = await get(mediaUrlOf(join(home, 'k', 'Picture 1.png')))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
    expect(await r.text()).toBe('0123456789')
  })

  it('serves byte ranges for seeking', async () => {
    const r = await get(mediaUrlOf(join(home, 'k', 'v.mp4')), { Range: 'bytes=2-4' })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await r.text()).toBe('cde')
    expect((await get(mediaUrlOf(join(home, 'k', 'v.mp4')), { Range: 'bytes=20-' })).status).toBe(416)
  })

  it('refuses non-media, sensitive, symlinked-to-non-media and missing files', async () => {
    expect((await get(mediaUrlOf(join(home, 'k', 'notes.txt')))).status).toBe(403)
    expect((await get(mediaUrlOf(join(home, '.ssh', 'id.png')))).status).toBe(403)
    expect((await get(mediaUrlOf(join(home, 'userdata', 'a.png')))).status).toBe(403)
    expect((await get(mediaUrlOf(join(home, 'k', 'sneaky.png')))).status).toBe(403)
    expect((await get(mediaUrlOf(join(home, 'k', 'missing.png')))).status).toBe(404)
    expect((await get(mediaUrlOf(join(home, 'k')) + '.png')).status).toBe(404)
  })
})
