// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { OLD_MEDIA_NOTE_TAG } from './legacy-names'
import { MEDIA_NOTE, extractMedia, mediaKind, mediaUrlOf, stripMediaNote, withMediaNote } from './media'

describe('mediaKind', () => {
  it('classifies by extension, case-insensitively', () => {
    expect(mediaKind('/a/b.PNG')).toBe('image')
    expect(mediaKind('/a/b.mp4')).toBe('video')
    expect(mediaKind('/a/b.mov')).toBe('video')
    expect(mediaKind('/a/b.mp3')).toBe('audio')
    expect(mediaKind('/a/b.pdf')).toBeNull()
    expect(mediaKind('/a/png')).toBeNull()
  })
})

describe('extractMedia', () => {
  it('takes MEDIA: tags out of the text and drops the lines they emptied', () => {
    const r = extractMedia('The two pictures are done:\n\nMEDIA:/x/A-feed.png\n- MEDIA:/x/B-feed.png\n\nIs this fine?')
    expect(r.paths).toEqual(['/x/A-feed.png', '/x/B-feed.png'])
    expect(r.text).toBe('The two pictures are done:\n\nIs this fine?')
  })

  it('keeps the rest of a line with a tag in it, and quoted tag paths with spaces', () => {
    const r = extractMedia('Here is the video: MEDIA:"/x/a b.mp4" have a look')
    expect(r.paths).toEqual(['/x/a b.mp4'])
    expect(r.text).toBe('Here is the video:  have a look')
  })

  it('finds bare and backticked media paths but leaves them in the text', () => {
    const text = 'Feed:\n- /Users/g/k/A-feed.png\n- `/Users/g/k/Képernyőfotó 1.png`\n- (/Users/g/k/v.mp4).'
    const r = extractMedia(text)
    expect(r.text).toBe(text)
    expect(r.paths).toEqual(['/Users/g/k/Képernyőfotó 1.png', '/Users/g/k/A-feed.png', '/Users/g/k/v.mp4'])
  })

  it('reads markdown image/link targets and file:// urls', () => {
    const r = extractMedia('![picture](/x/a.webp) and [video](file:///x/b%20c.webm)')
    expect(r.paths).toEqual(['/x/a.webp', '/x/b c.webm'])
  })

  it('ignores non-media files, urls, relative paths and fenced code', () => {
    const r = extractMedia('/x/a.pdf https://e.com/a.png ./a.png\n```\nls /x/a.png\n```\nMEDIA:/x/report.md')
    expect(r.paths).toEqual([])
  })

  it('lists a path once', () => {
    expect(extractMedia('MEDIA:/x/a.png and /x/a.png').paths).toEqual(['/x/a.png'])
  })
})

describe('media note', () => {
  it('round-trips: appended to the sent text, hidden in the transcript', () => {
    const sent = withMediaNote('Make 4 pictures')
    expect(sent).toContain(MEDIA_NOTE)
    expect(stripMediaNote(sent)).toBe('Make 4 pictures')
    expect(stripMediaNote('nothing')).toBe('nothing')
    // a transcript stored by an older version carries the Hungarian note
    expect(stripMediaNote('Make 4 pictures\n\n' + OLD_MEDIA_NOTE_TAG + ' ez a chatfelület megjeleníti a képeket, videókat és hangfájlokat. Helyi fájlt így küldj: MEDIA:/abszolút/útvonal (soronként egyet), ne írd, hogy nem tudod csatolni.]')).toBe('Make 4 pictures')
  })
  it('hides a note a preview cut short, but not other bracketed text', () => {
    expect(stripMediaNote('hi ' + MEDIA_NOTE.slice(0, 30) + '…')).toBe('hi')
    expect(stripMediaNote('hi ' + OLD_MEDIA_NOTE_TAG + ' something else]')).toBe('hi ' + OLD_MEDIA_NOTE_TAG + ' something else]')
  })
})

describe('mediaUrlOf', () => {
  it('encodes each path segment under the local host', () => {
    expect(mediaUrlOf('/Users/g/a b/Kép#1.png')).toBe('nisso-media://local/Users/g/a%20b/K%C3%A9p%231.png')
  })
})
