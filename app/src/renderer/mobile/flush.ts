// What has to be saved before the iPhone app around this page lets it out of sight. An editor hooks in with `onFlush`.
const savers = new Set<() => Promise<unknown> | void>()

/** `save` is called then, and waited for (the app waits 2 s at most). Returns how to take it back. */
export function onFlush(save: () => Promise<unknown> | void): () => void {
  savers.add(save)
  return () => void savers.delete(save)
}

/** Never rejects: what could not be saved is the editor's to say, and to keep. */
export async function flushAll(): Promise<void> {
  await Promise.allSettled([...savers].map(async (save) => save()))
}
