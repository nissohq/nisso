import fs from 'node:fs'
import { join } from 'node:path'

/** A memory write that waits for the memory's home. `id` is also Hindsight's operation_id: sent twice, stored once. */
export interface Waiting {
  id: string
  path: string
  body: Record<string, unknown>
}

const NAME = /^(\d{12})-([0-9a-f-]{36})\.json$/

/** The writes that wait, one owner-only file each, in the order they came. Survives a restart. */
export class Outbox {
  private next = 1

  constructor(private readonly dir: string) {
    const last = this.names().at(-1)
    if (last) this.next = Number(NAME.exec(last)![1]) + 1
  }

  private names(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((n) => NAME.test(n)).sort()
    } catch {
      return []
    }
  }

  size(): number {
    return this.names().length
  }

  /** On disk (and synced) before it returns: only then may the bot be told that the write is accepted. */
  add(w: Waiting): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = join(this.dir, `${String(this.next++).padStart(12, '0')}-${w.id}.json`)
    const tmp = `${file}.tmp`
    const fd = fs.openSync(tmp, 'w', 0o600)
    try {
      // Whole, or it throws (a full disk): writeSync may write less and say nothing.
      fs.writeFileSync(fd, JSON.stringify(w))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    const dir = fs.openSync(this.dir, 'r')
    try {
      fs.fsyncSync(dir)
    } finally {
      fs.closeSync(dir)
    }
  }

  has(id: string): boolean {
    return this.names().some((n) => NAME.exec(n)![2] === id)
  }

  /** The oldest one, or null. A file that cannot be read is set aside (`.bad`), so it cannot block the rest. */
  first(): (Waiting & { done(): void; refuse(): void }) | null {
    for (const n of this.names()) {
      const file = join(this.dir, n)
      try {
        const w = JSON.parse(fs.readFileSync(file, 'utf8')) as Waiting
        if (typeof w.id !== 'string' || typeof w.path !== 'string' || !w.body || typeof w.body !== 'object') throw new Error('not a waiting write')
        return { ...w, done: () => fs.rmSync(file, { force: true }), refuse: () => fs.renameSync(file, `${file}.bad`) }
      } catch (e) {
        console.error(`Memory outbox: ${n} set aside:`, e instanceof Error ? e.message : e)
        fs.renameSync(file, `${file}.bad`)
      }
    }
    return null
  }
}
