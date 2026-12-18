import { MAX_ATTACHED_BYTES } from '../shared/chat'
import { encodeError } from '../shared/i18n/encode'
import type { NissoApi } from '../shared/ipc'

type Staged = { path: string; size: number }

/**
 * A picked file of this Mac. Its path comes from Electron, for the file itself: the page cannot name one. What has no path
 * (made in the page, as by pasting) goes by bytes.
 */
export function uploadFile(d: {
  pathOf(file: File): string
  copy(path: string): Promise<Staged>
  forget(path: string): Promise<unknown>
  sendBytes(bytes: Uint8Array, name: string, profile: string): Promise<Staged>
}): NissoApi['chatUploadFile'] {
  return (file, profile, o) => {
    let isStopped = false
    const stopped = new Promise<never>((_, reject) =>
      o.onStop(() => {
        isStopped = true
        reject(new Error('The upload was stopped'))
      })
    )
    const run = async (): Promise<Staged> => {
      const path = d.pathOf(file)
      if (!path && file.size > MAX_ATTACHED_BYTES) throw new Error(encodeError('chat.tooLargeFile', { mb: MAX_ATTACHED_BYTES / 1024 / 1024 }))
      const r = path ? await d.copy(path) : await d.sendBytes(new Uint8Array(await file.arrayBuffer()), file.name, profile)
      // A copy cannot be ended while it is made.
      if (isStopped) void d.forget(r.path).catch(() => undefined)
      return r
    }
    return Promise.race([run(), stopped])
  }
}
