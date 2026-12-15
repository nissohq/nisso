import { describe, expect, it } from 'vitest'
import { PROJECT_COLORS, cleanProjectDescription, cleanProjectName, isMoreThan, projectRev, readFolderState, projectSlug, stripNotes, stripProjectNote, stripProjectParts, visibleText, type DocNow, type Project } from './projects'

const p: Project = {
  id: 'p_1', slug: 'a', name: 'A', color: '#126fd4', description: '', folder: 'a', board: null,
  createdBy: null, createdAt: 1, updatedAt: 1, archived: false
}

describe('projectSlug', () => {
  it('makes a folder-safe name', () => {
    expect(projectSlug('Caf\u00e9 \u00dcber Se\u00f1or', [])).toBe('cafe-uber-senor')
    expect(projectSlug('🎁', [])).toBe('projekt')
    expect(projectSlug('../../x', [])).toBe('x')
  })
  it('never repeats a taken slug', () => {
    expect(projectSlug('Webshop', ['webshop'])).toBe('webshop-2')
    expect(projectSlug('Webshop', ['webshop', 'webshop-2'])).toBe('webshop-3')
  })
})

describe('projectRev', () => {
  it('changes with name, description, folder and board only', () => {
    expect(projectRev({ ...p, color: '#b3261e', archived: true, updatedAt: 9 })).toBe(projectRev(p))
    for (const patch of [{ name: 'B' }, { description: 'new' }, { folder: 'b' }, { board: 'x' }]) {
      expect(projectRev({ ...p, ...patch })).not.toBe(projectRev(p))
    }
  })
})

it('has the seven colors', () => {
  expect(PROJECT_COLORS).toEqual(['#126fd4', '#b3261e', '#5b5bd6', '#2f7d4f', '#8a5a00', '#9a3a9a', '#4a4a4a'])
})

const BLOCK = '<nisso-project id="p_1" rev="r">\nx\n</nisso-project>'
const CANCEL = '<nisso-project id="" rev="">\nThis conversation is in no project now.\n</nisso-project>'

describe('stripProjectNote', () => {
  it('takes the engine block off the end', () => {
    expect(stripProjectNote(`Hi\n\n${BLOCK}`)).toBe('Hi')
    expect(stripProjectNote(`Hi\n\n${CANCEL}\n`)).toBe('Hi')
    expect(stripProjectNote(`Hi\n\n${BLOCK}\n\n${CANCEL}`)).toBe('Hi')
    expect(stripProjectNote(BLOCK)).toBe('')
  })
  it('keeps the owner\'s own text and a memory block before it', () => {
    expect(stripProjectNote('a <nisso-project> b')).toBe('a <nisso-project> b')
    expect(stripProjectNote('a <nisso-project id="p" rev="r">b</nisso-project> c')).toBe('a <nisso-project id="p" rev="r">b</nisso-project> c')
    expect(stripProjectNote(`Hi\n\n<memory-context>m</memory-context>\n\n${BLOCK}`)).toBe('Hi\n\n<memory-context>m</memory-context>')
  })
  it('cuts a block that a preview left open, only when asked', () => {
    const cut = 'Hi\n\n<nisso-project id="p_1" rev="r">\nThis conv'
    expect(stripProjectNote(cut, true)).toBe('Hi')
    expect(stripProjectNote(cut)).toBe(cut)
  })
  it('cuts a block the engine\'s preview cut anywhere, spaces and dots included', () => {
    const full = 'Hi\n\n' + BLOCK
    // The engine's preview: new lines become spaces, a long one ends with "...".
    const shape = (t: string, n: number) => (t.replace(/\n/g, ' ').length > n ? t.replace(/\n/g, ' ').slice(0, n) + '...' : t.replace(/\n/g, ' '))
    for (let n = 4 + 7; n <= full.length; n++) {
      expect(stripProjectNote(shape(full, n), true), `cut at ${n}`).toBe('Hi')
    }
    expect(stripProjectNote('Hi \u2026'.replace(' \u2026', '  <nisso-pro\u2026'), true)).toBe('Hi')
    expect(stripProjectNote('Hi  <nisso-project id="p_1" re', true)).toBe('Hi')
  })
  it('keeps short or unrelated tails of the owner\'s text', () => {
    expect(stripProjectNote('Hi  <nis', true)).toBe('Hi  <nis')
    expect(stripProjectNote('use <nisso-project> here', true)).toBe('use <nisso-project> here')
    expect(stripProjectNote('x<nisso-', true)).toBe('x<nisso-')
  })
  it('needs the blank line before a block', () => {
    const own = 'see <nisso-project id="p" rev="r"> and </nisso-project>'
    expect(stripProjectNote(own)).toBe(own)
  })
  it('hides the media note too', () => {
    expect(stripNotes('Hi\n\n[This app: this chat shows images, videos and audio files. Send a local file like this: MEDIA:/absolute/path (one per line); do not say that you cannot attach it.]\n\n' + BLOCK)).toBe('Hi')
  })
})

describe('stripProjectParts', () => {
  it('shows the text and the picture only', () => {
    const img = { type: 'image_url', image_url: { url: 'x.png' } }
    expect(stripProjectParts([{ type: 'text', text: 'Look' }, img, { type: 'text', text: BLOCK }])).toEqual([{ type: 'text', text: 'Look' }, img])
    expect(stripProjectParts([{ type: 'text', text: `Look\n\n${BLOCK}` }, img])).toEqual([{ type: 'text', text: 'Look' }, img])
  })
  it('leaves anything else as it was', () => {
    const parts = [{ type: 'text', text: 'a' }, { type: 'image_url', text: BLOCK }]
    expect(stripProjectParts(parts)).toEqual(parts)
    expect(stripProjectParts(null)).toBe(null)
  })
})

describe('cleanProjectName, cleanProjectDescription', () => {
  it('take out what cannot be seen, and keep emoji whole', () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'
    const flag = '\u{1F3F3}\ufe0f\u200d\u{1F308}'
    const dev = '\u{1F469}\u{1F3FD}\u200d\u{1F4BB}'
    for (const name of ['\u200b', ' \u200d ', '\u0000\u0007', '\ufeff\u202e', '\ufe0f', '\u3164', 5, null]) expect(cleanProjectName(name), JSON.stringify(name)).toBe('')
    expect(cleanProjectName(' Web\u200b\n shop\u200d ')).toBe('Web shop')
    expect(cleanProjectName(`${family} ${flag} ${dev} Caf\u00e9`)).toBe(`${family} ${flag} ${dev} Caf\u00e9`)
    expect(cleanProjectDescription(`a\r\nb\rc\td\u0007\u202e\u200b ${family}`)).toBe(`a\nb\nc\td ${family}`)
  })
  it('keep the flags that are written with tags, but no other tag', () => {
    const tags = (s: string): string => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')
    const england = `\u{1F3F4}${tags('gbeng')}\u{E007F}`
    for (const clean of [cleanProjectName, cleanProjectDescription]) {
      expect(clean(`${england} Caf\u00e9`)).toBe(`${england} Caf\u00e9`)
      // Text that only a machine reads: without the flag, without an end, and more of it than a flag has.
      expect(clean(`A${tags('gbeng')}\u{E007F}`)).toBe('A')
      expect(clean(`\u{1F3F4}${tags('gbeng')}`)).toBe('\u{1F3F4}')
      expect(clean(`\u{1F3F4}${tags('ignoreallofit')}\u{E007F}`)).toBe('\u{1F3F4}')
    }
  })
  it('keep a joiner and a non-joiner between letters, where a script needs them', () => {
    const persian = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'
    const sinhala = '\u0dc1\u0dca\u200d\u0dbb\u0dd3'
    for (const clean of [cleanProjectName, cleanProjectDescription]) {
      expect(clean(`${persian} ${sinhala}`)).toBe(`${persian} ${sinhala}`)
      expect(clean('a\u200c \u200db 1\u200d2 \u200c')).toBe(clean('a b 12 '))
    }
  })
})

describe('readFolderState', () => {
  it('keeps what is whole, and takes any broken value for no folders', () => {
    const a = { id: 'f1', name: 'Clients' }
    const m = { folder: 'f1', title: 'T', profile: 'neo' }
    expect(readFolderState({ folders: [{ ...a, collapsed: true }, { id: 3 }, null], members: { s1: m, s2: { folder: 'f1' }, s3: { folder: 'gone' }, s4: null } }))
      .toEqual({ folders: [a], members: { s1: m, s2: { folder: 'f1', title: '', profile: 'default' } } })
    for (const v of [null, 5, [], {}, { folders: {} }, { folders: [a] }]) expect(readFolderState(v).members).toEqual({})
    expect(readFolderState('x')).toEqual({ folders: [], members: {} })
  })
})

describe('visibleText', () => {
  it('shows the code of what cannot be seen or turns the text round', () => {
    expect(visibleText('a\u202egpj.md')).toBe('a[U+202E]gpj.md')
    expect(visibleText('a\u200bb\nc\u2028d\u3164e\u00adf\ufe0fg')).toBe('a[U+200B]b[U+000A]c[U+2028]d[U+3164]e[U+00AD]f[U+FE0F]g')
  })
  it('leaves words and emoji as they are', () => {
    for (const s of ['offers/price list (1).md', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u2764\ufe0f.md', '1\ufe0f\u20e3', '\u0645\u06cc\u200c\u062e', 'Cafe\u0301']) expect(visibleText(s)).toBe(s)
  })
})

describe('isMoreThan', () => {
  const folder = (x: Partial<DocNow>): DocNow => ({ kind: 'folder', ...x })
  it('a size that is not known is accepted only by who saw that it is not', () => {
    const unread = folder({ unread: true })
    for (const seen of [undefined, folder({ files: 0 }), folder({ files: 0, more: true }), folder({ files: 500, more: true, hidden: true })]) expect(isMoreThan(unread, seen)).toBe(true)
    for (const now of [unread, { kind: 'file' as const }, folder({ files: 3, hidden: true }), folder({ files: 500, more: true })]) expect(isMoreThan(now, unread)).toBe(false)
  })
  it('"more" counts only at the limit, and hidden files are told apart', () => {
    expect(isMoreThan(folder({ files: 9 }), folder({ files: 0, more: true }))).toBe(true)
    expect(isMoreThan(folder({ files: 500, more: true }), folder({ files: 500, more: true }))).toBe(false)
    expect(isMoreThan(folder({ files: 500, more: true, hidden: true }), folder({ files: 500, more: true }))).toBe(true)
    expect(isMoreThan(folder({ files: 1 }), folder({ files: 2, hidden: true }))).toBe(false)
  })
})
