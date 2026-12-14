// How much of a stranger's markdown is drawn. Anything over is plain text.

export const LIMITS = {
  /** Characters. */
  length: 20_000,
  /** Of the parsed text: its parts, with the cells that a table is filled up with. */
  nodes: 5000,
  depth: 50,
  /** The same, of all that is drawn of a conversation. */
  conversation: 25_000,
  /** Messages on the screen at first. */
  shown: 200,
  // What the parser itself cannot stand. All of them far over what people write.
  lines: 2000,
  /** Between two empty lines. */
  marks: 2000,
  /** Opened by one line. */
  levels: 100
}

/** What the parser looks back from: the time grows with the square of it. */
const MARKS = /[*_~]+|\]|<[?!]/g
/** What opens a quote, a list or a footnote. */
const LEVEL = /[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)|\[\^(?:\\.|[^\\\]])+\]:)/y

function levelsOf(line: string): number {
  let n = 0
  LEVEL.lastIndex = 0
  while (n <= LIMITS.levels && LEVEL.test(line)) n++
  return n
}

/**
 * Whether the markdown parser itself would take too long with it: the worst found that is let through took 0.7 s, without it 10 s and more. It only
 * guards the parser (which never takes much memory of such a length); what comes out is measured by `limitTree`.
 */
export function tooMuchToParse(text: string): boolean {
  if (text.length > LIMITS.length) return true
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > LIMITS.lines) return true
  let marks = 0
  for (const line of lines) {
    // No mark is looked for over an empty line.
    marks = line.trim() ? marks + (line.match(MARKS)?.length ?? 0) : 0
    if (marks > LIMITS.marks || levelsOf(line) > LIMITS.levels) return true
  }
  return false
}

interface Node {
  type: string
  children?: Node[]
  align?: unknown[] | null
  identifier?: string
  url?: string
  title?: string | null
}

/** Of an address or a title: a longer one leads nowhere anyway (`strangerUrl`). */
const MAX_TARGET = 2000

/**
 * A remark plugin: throws when the parsed text is too much to be drawn, before it is made into elements; otherwise tells
 * `measured` how much it is. What every use of a reference would copy is cut, and counted as often as it is used.
 */
export function limitTree(measured?: (nodes: number) => void) {
  return (tree: Node): void => {
    const { nodes, depth } = LIMITS
    let n = 0
    const check = (): void => {
      if (n > nodes) throw new Error('too much to draw')
    }
    const definitions = new Map<string, number>()
    const uses: string[] = []
    const id = (x: Node): string => String(x.identifier).toUpperCase()
    const todo: [Node, number][] = [[tree, 0]]
    while (todo.length) {
      const [x, d] = todo.pop()!
      // Every row is filled up to the width of the head; not all of those cells are in the tree yet.
      if (x.type === 'table') n += (x.children?.length ?? 0) * (x.align?.length ?? 0)
      // Each is shown as a link there, and one back.
      else if (x.type === 'footnoteReference') n += 7
      else if (x.type !== 'tableCell') n++
      check()
      if (d > depth) throw new Error('too deep to draw')
      if (x.url && x.url.length > MAX_TARGET) x.url = ''
      if (x.title && x.title.length > MAX_TARGET) x.title = null
      if (x.type === 'definition') definitions.set(id(x), Math.max(definitions.get(id(x)) ?? 0, (x.url?.length ?? 0) + (x.title?.length ?? 0)))
      if (x.type === 'linkReference' || x.type === 'imageReference') uses.push(id(x))
      for (const c of x.children ?? []) todo.push([c, d + 1])
    }
    for (const u of uses) n += Math.floor((definitions.get(u) ?? 0) / 100)
    check()
    measured?.(n)
  }
}
