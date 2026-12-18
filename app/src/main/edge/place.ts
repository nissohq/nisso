import type { StateFile } from '../state-file'
import { DEFAULT_PLACE, type EdgePlace } from './geometry'

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function placeOf(v: unknown): EdgePlace {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof EdgePlace, unknown>>
  const chat = (o.chat && typeof o.chat === 'object' ? o.chat : {}) as { x?: unknown; y?: unknown }
  return {
    displayId: num(o.displayId) ? o.displayId : null,
    side: o.side === 'left' ? 'left' : DEFAULT_PLACE.side,
    y: num(o.y) ? Math.min(1, Math.max(0, o.y)) : DEFAULT_PLACE.y,
    chat: num(chat.x) && num(chat.y) ? { x: chat.x, y: chat.y } : null
  }
}

/** The tab's and the chat's place, kept over restarts (userData/edge-tab.json). */
export class EdgePlaceStore {
  private place: EdgePlace

  constructor(private readonly file: StateFile) {
    this.place = placeOf(file.read<unknown>(null))
  }

  get(): EdgePlace {
    return this.place
  }

  set(p: EdgePlace): void {
    this.place = p
    try {
      this.file.write(p)
    } catch (e) {
      console.warn('The edge tab\'s place could not be saved:', e instanceof Error ? e.message : e)
    }
  }
}
