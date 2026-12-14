import { extractMedia } from '../../shared/media'

export interface TurnPart {
  type: string
  text?: string
}

/**
 * Splits a bot turn into its work (thinking, calls and the commentary between them) and what stays visible:
 * the answer after the last call, images, and texts that show media. A finished turn that has no closing text
 * keeps its last text visible, so something can always be read.
 */
export function splitTurn<T extends TurnPart>(parts: readonly T[], running: boolean): { work: T[]; shown: T[] } {
  const lastCall = parts.reduce((at, p, i) => (p.type === 'tool-call' ? i : at), -1)
  const lastText = parts.reduce((at, p, i) => (p.type === 'text' ? i : at), -1)
  const isWork = (p: T, i: number): boolean => {
    if (p.type === 'tool-call' || p.type === 'reasoning') return true
    if (p.type !== 'text' || i > lastCall || (!running && i === lastText)) return false
    return extractMedia(p.text ?? '').paths.length === 0
  }
  return { work: parts.filter(isWork), shown: parts.filter((p, i) => !isWork(p, i)) }
}
