import type { WebContents } from 'electron'
import { forgetStaged, stageFromPath } from './staging'

interface Copies {
  paths: string[]
  /** How often the page was loaded again. */
  age: number
}
const all = new WeakMap<WebContents, Copies>()

function copiesOf(page: WebContents): Copies {
  const known = all.get(page)
  if (known) return known
  const c: Copies = { paths: [], age: 0 }
  all.set(page, c)
  const gone = (): void => {
    c.age++
    for (const p of c.paths.splice(0)) void forgetStaged(p)
  }
  page.on('did-navigate', gone).on('destroyed', gone).on('render-process-gone', gone)
  return c
}

/**
 * Copies a file for a page's message. When the page is closed or loaded again, nobody knows of its copies any more, be they
 * finished or not: they are deleted, up to 2 GB each. Those that went out with a message stay.
 */
export async function copyForPage(page: WebContents | undefined, path: string): Promise<{ path: string; size: number }> {
  if (!page) return stageFromPath(path)
  const c = copiesOf(page)
  const { age } = c
  const r = await stageFromPath(path)
  if (c.age === age && !page.isDestroyed()) c.paths.push(r.path)
  else await forgetStaged(r.path)
  return r
}
