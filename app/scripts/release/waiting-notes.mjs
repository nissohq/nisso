// The notes that wait for the next release, docs/releases/next.json: one line per change, `{ "kind", "hu", "en" }`.
// The first sentence is the headline. The app's update page shows them as a plain list, the changelogs in groups.

/** Every kind with its title in the changelogs, in the order they are shown; `color` is the website's accent. */
export const KINDS = {
  new: { title: 'New features', color: 'violet' },
  improved: { title: 'Improvements', color: 'emerald' },
  fixed: { title: 'Bug fixes', color: 'ink' }
}

/** The lines of the file, texts trimmed. The file was `{ hu: [], en: [] }` up to 0.1.1: those lines have no kind. */
export function parseNotes(text) {
  const raw = JSON.parse(text)
  const list = Array.isArray(raw) ? raw : (raw.en ?? []).map((en, i) => ({ en, hu: raw.hu?.[i] }))
  return list.map((l) => ({ kind: l?.kind, hu: String(l?.hu ?? '').trim(), en: String(l?.en ?? '').trim() }))
}

/** One change per line, so two branches that each add one are easy to merge. */
export const formatNotes = (lines) => (lines.length ? `[\n${lines.map((l) => `  ${JSON.stringify(l)}`).join(',\n')}\n]\n` : '[]\n')

/** The waiting lines without the released ones: lines that came to main after the release was prepared stay. */
export const removeReleased = (lines, released) => lines.filter((l) => !released.some((r) => r.en === l.en && r.hu === l.hu))

/** The lines by kind; throws when there is none, or one cannot be shown to everybody. */
export function checkNotes(lines) {
  if (!lines.length) throw new Error('docs/releases/next.json has no line for this release')
  for (const l of lines) {
    if (!Object.hasOwn(KINDS, l.kind)) throw new Error(`docs/releases/next.json: "kind" must be ${Object.keys(KINDS).join(', ')} here: ${l.en || l.hu}`)
    if (!l.hu || !l.en) throw new Error(`docs/releases/next.json: both "hu" and "en" are needed here: ${l.en || l.hu}`)
  }
  return Object.keys(KINDS).flatMap((k) => lines.filter((l) => l.kind === k))
}

/** What the update feed holds. */
export const feedNotes = (lines) => ({ hu: lines.map((l) => l.hu), en: lines.map((l) => l.en) })

const groups = (lines) => Object.entries(KINDS).map(([kind, k]) => ({ ...k, lines: lines.filter((l) => l.kind === kind) })).filter((g) => g.lines.length)

/** For CHANGELOG.md and the GitHub release. */
export const notesMarkdown = (lines) => groups(lines).map((g) => `### ${g.title}\n\n${g.lines.map((l) => `- ${l.en}\n`).join('')}`).join('\n')

/** The sections of the website's changelog entry. */
export const notesSections = (lines) =>
  groups(lines).map(({ title, color, lines: own }) => ({
    title,
    color,
    items: own.map(({ en }) => {
      const [, head, rest] = /^(.+?[.!?])\s+(\S.*)$/s.exec(en) ?? [null, en, null]
      return rest ? { title: head, text: rest } : { title: head }
    })
  }))
