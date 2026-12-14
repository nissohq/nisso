import type { ImportState } from '../../shared/importer'

interface Run {
  state(): ImportState
  on(event: 'state', cb: (s: ImportState) => void): unknown
  off(event: 'state', cb: (s: ImportState) => void): unknown
}

/** Calls `onEnd` once for every run that comes to its end. Not for one that the user stopped, nor for a start that was
 * refused: that falls back to the result of the run before it. */
export function watchImportEnd(run: Run, onEnd: () => void): () => void {
  const isOver = (s: ImportState) => s.status === 'done' || s.status === 'cancelled'
  const first = run.state()
  let known = isOver(first) ? first.result : null
  const onState = (s: ImportState) => {
    if (!isOver(s) || !s.result || s.result === known) return
    known = s.result
    if (s.status === 'done') onEnd()
  }
  run.on('state', onState)
  return () => void run.off('state', onState)
}
