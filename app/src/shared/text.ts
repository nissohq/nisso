// Cutting text for the phone. Also part of the iPhone app, whose JavaScript may have no Intl, or none with a Segmenter.

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

/** The whole characters of `s` (an emoji is one). Without a segmenter an emoji made of several may come apart, but none is halved. */
function* characters(s: string): Generator<string> {
  if (!segmenter) return yield* s
  for (const { segment } of segmenter.segment(s)) yield segment
}

/** `s` when its size is at most `max`; else as many whole characters as fit, with an ellipsis. */
export function cutWhole(s: string, max: number, size: (s: string) => number = (x) => x.length): string {
  if (size(s) <= max) return s
  let room = max - size('…')
  let end = 0
  for (const c of characters(s)) {
    room -= size(c)
    if (room < 0) break
    end += c.length
  }
  return `${s.slice(0, end)}…`
}

/** Half an emoji is no valid JSON for the phone, which then could not read any of it. */
export const wellFormed = (s: string): string => s.replace(/[\ud800-\udfff]/gu, '\ufffd')
