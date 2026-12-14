export const BOARD_CHANGE_DEBOUNCE_MS = 500

/** Collapses bursts of feed events into one `emit(slug)` per board, 500 ms after the last event. */
export function createBoardChangeNotifier(emit: (slug: string) => void, delayMs = BOARD_CHANGE_DEBOUNCE_MS) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  return {
    changed(slug: string, eventCount = 1): void {
      if (eventCount <= 0) return
      const prev = timers.get(slug)
      if (prev) clearTimeout(prev)
      timers.set(
        slug,
        setTimeout(() => {
          timers.delete(slug)
          emit(slug)
        }, delayMs)
      )
    },
    dispose(): void {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    }
  }
}
